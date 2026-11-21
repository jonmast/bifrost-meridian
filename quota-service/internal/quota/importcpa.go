package quota

import (
	"context"
	"database/sql"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"sort"
	"time"

	_ "modernc.org/sqlite" // CPA Manager Plus's usage database
)

// cpaProviders maps CPA Manager Plus providers to Upstreams; others are
// ignored. opencode-go also appears under its old OpenAI-compatible name.
var cpaProviders = map[string]string{
	"claude":                        UpstreamClaude,
	"copilot":                       UpstreamCopilot,
	"github-copilot":                UpstreamCopilot,
	"opencode-go":                   UpstreamOpenCodeGo,
	"openai-compatible-opencode go": UpstreamOpenCodeGo,
}

type cpaUsage struct {
	tokens  [2][24]float64
	records int64
	days    int
}

// ImportCPA runs the import-cpa subcommand: it reads the successful requests
// in CPA Manager Plus's usage_events from a SQLite file, collapses each mapped
// provider into a day type × hour shape normalized to 1 per day type, and
// replaces that Upstream's profile_seed rows. Upstreams under the 20-record
// floor are skipped. It prints each shape.
func ImportCPA(ctx context.Context, args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("import-cpa", flag.ContinueOnError)
	fs.SetOutput(stdout)
	sqlitePath := fs.String("sqlite", "", "path to CPA Manager Plus's usage.sqlite")
	dsn := fs.String("dsn", "", "Quota Service Postgres DSN")
	tz := fs.String("tz", "", "time zone for day type and hour (default: local, as the service uses TZ)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *sqlitePath == "" || *dsn == "" {
		fs.Usage()
		return errors.New("import-cpa: --sqlite and --dsn are required")
	}
	loc := time.Local
	if *tz != "" {
		var err error
		if loc, err = time.LoadLocation(*tz); err != nil {
			return fmt.Errorf("import-cpa: --tz: %w", err)
		}
	}

	usage, ignored, err := readCPAUsage(ctx, *sqlitePath, loc)
	if err != nil {
		return err
	}

	st, err := openStore(ctx, *dsn)
	if err != nil {
		return err
	}
	defer st.close()
	if err := st.migrate(ctx); err != nil {
		return err
	}

	for _, provider := range ignored {
		fmt.Fprintf(stdout, "%s: ignored (not an Upstream)\n", provider)
	}
	upstreams := make([]string, 0, len(usage))
	for upstream := range usage {
		upstreams = append(upstreams, upstream)
	}
	sort.Strings(upstreams)
	importedAt := time.Now()
	for _, upstream := range upstreams {
		u := usage[upstream]
		if u.records < projectionMinRecords {
			fmt.Fprintf(stdout, "%s: skipped, %d records (under %d); stays uniform\n", upstream, u.records, projectionMinRecords)
			continue
		}
		if !u.hasTokens() {
			fmt.Fprintf(stdout, "%s: skipped, no token counts; stays uniform\n", upstream)
			continue
		}
		seed := normalizeSeed(u)
		if err := st.replaceSeed(ctx, upstream, seed, importedAt); err != nil {
			return fmt.Errorf("write %s seed: %w", upstream, err)
		}
		printSeed(stdout, upstream, u, seed)
	}
	return nil
}

// readCPAUsage sums successful requests per Upstream, bucketed by day type and
// hour in loc. A request's weight is what CPA counted: input (cache excluded),
// output and reasoning tokens. It also returns the providers it ignored.
func readCPAUsage(ctx context.Context, path string, loc *time.Location) (map[string]*cpaUsage, []string, error) {
	db, err := sql.Open("sqlite", "file:"+(&url.URL{Path: path}).EscapedPath()+"?mode=ro")
	if err != nil {
		return nil, nil, err
	}
	defer db.Close()

	rows, err := db.QueryContext(ctx, `SELECT provider, timestamp_ms,
		COALESCE(normalized_uncached_input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(reasoning_tokens, 0)
		FROM usage_events WHERE failed = 0`)
	if err != nil {
		return nil, nil, fmt.Errorf("read CPA usage_events: %w", err)
	}
	defer rows.Close()

	usage := map[string]*cpaUsage{}
	dates := map[string]map[string]bool{}
	ignored := map[string]bool{}
	for rows.Next() {
		var provider string
		var ms, tokens int64
		if err := rows.Scan(&provider, &ms, &tokens); err != nil {
			return nil, nil, err
		}
		upstream, ok := cpaProviders[provider]
		if !ok {
			ignored[provider] = true
			continue
		}
		if usage[upstream] == nil {
			usage[upstream] = &cpaUsage{}
			dates[upstream] = map[string]bool{}
		}
		local := time.UnixMilli(ms).In(loc)
		u := usage[upstream]
		u.tokens[dayTypeIndexOf(local)][local.Hour()] += float64(max(tokens, 0))
		u.records++
		dates[upstream][local.Format(time.DateOnly)] = true
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	for upstream, u := range usage {
		u.days = len(dates[upstream])
	}
	names := make([]string, 0, len(ignored))
	for provider := range ignored {
		names = append(names, provider)
	}
	sort.Strings(names)
	return usage, names, nil
}

func (u *cpaUsage) hasTokens() bool {
	for d := range u.tokens {
		for _, t := range u.tokens[d] {
			if t > 0 {
				return true
			}
		}
	}
	return false
}

// normalizeSeed scales each day type to sum to 1; a day type without tokens
// gets a flat shape.
func normalizeSeed(u *cpaUsage) *seedProfile {
	seed := &seedProfile{sourceDays: u.days}
	for d := range u.tokens {
		total := 0.0
		for _, t := range u.tokens[d] {
			total += t
		}
		for h, t := range u.tokens[d] {
			if total > 0 {
				seed.weights[d][h] = t / total
			} else {
				seed.weights[d][h] = 1.0 / 24
			}
		}
	}
	return seed
}

func printSeed(w io.Writer, upstream string, u *cpaUsage, seed *seedProfile) {
	fmt.Fprintf(w, "%s: %d records over %d days\n", upstream, u.records, u.days)
	fmt.Fprintf(w, "hour  %-8s %-8s\n", dayTypeNames[0], dayTypeNames[1])
	for h := range 24 {
		fmt.Fprintf(w, "%02d    %.4f   %.4f\n", h, seed.weights[0][h], seed.weights[1][h])
	}
}
