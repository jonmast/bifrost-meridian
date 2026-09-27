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

	_ "modernc.org/sqlite" // CPA's usage database
)

// cpaProviders maps CPA usage_buckets providers to Upstreams; others are ignored.
var cpaProviders = map[string]string{
	"claude":      UpstreamClaude,
	"opencode-go": UpstreamOpenCodeGo,
}

type cpaUsage struct {
	tokens  [2][24]float64
	records int64
	days    int
}

// ImportCPA runs the import-cpa subcommand: it reads CPA's usage_buckets from
// a SQLite file, collapses each mapped provider into a day type × hour shape
// normalized to 1 per day type, and replaces that Upstream's profile_seed
// rows. Providers under the 20-record floor are skipped. It prints each shape.
func ImportCPA(ctx context.Context, args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("import-cpa", flag.ContinueOnError)
	fs.SetOutput(stdout)
	sqlitePath := fs.String("sqlite", "", "path to CPA's SQLite database")
	dsn := fs.String("dsn", "", "Quota Service Postgres DSN")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *sqlitePath == "" || *dsn == "" {
		fs.Usage()
		return errors.New("import-cpa: --sqlite and --dsn are required")
	}

	usage, err := readCPAUsage(ctx, *sqlitePath)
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

	providers := make([]string, 0, len(usage))
	for p := range usage {
		providers = append(providers, p)
	}
	sort.Strings(providers)
	importedAt := time.Now()
	for _, provider := range providers {
		u := usage[provider]
		upstream, ok := cpaProviders[provider]
		if !ok {
			fmt.Fprintf(stdout, "%s: ignored (not an Upstream)\n", provider)
			continue
		}
		if u.records < projectionMinRecords {
			fmt.Fprintf(stdout, "%s: skipped, %d records (under %d); stays uniform\n", provider, u.records, projectionMinRecords)
			continue
		}
		if !u.hasTokens() {
			fmt.Fprintf(stdout, "%s: skipped, no token counts; stays uniform\n", provider)
			continue
		}
		seed := normalizeSeed(u)
		if err := st.replaceSeed(ctx, upstream, seed, importedAt); err != nil {
			return fmt.Errorf("write %s seed: %w", upstream, err)
		}
		printSeed(stdout, provider, upstream, u, seed)
	}
	return nil
}

func readCPAUsage(ctx context.Context, path string) (map[string]*cpaUsage, error) {
	db, err := sql.Open("sqlite", "file:"+(&url.URL{Path: path}).EscapedPath()+"?mode=ro")
	if err != nil {
		return nil, err
	}
	defer db.Close()

	usage := map[string]*cpaUsage{}
	get := func(provider string) *cpaUsage {
		if usage[provider] == nil {
			usage[provider] = &cpaUsage{}
		}
		return usage[provider]
	}

	rows, err := db.QueryContext(ctx, `SELECT provider, SUM(records_seen), COUNT(DISTINCT date) FROM usage_buckets GROUP BY provider`)
	if err != nil {
		return nil, fmt.Errorf("read CPA usage_buckets: %w", err)
	}
	for rows.Next() {
		var provider string
		var records int64
		var days int
		if err := rows.Scan(&provider, &records, &days); err != nil {
			rows.Close()
			return nil, err
		}
		u := get(provider)
		u.records, u.days = records, days
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	rows, err = db.QueryContext(ctx, `SELECT provider, day_type, hour, SUM(token_sum) FROM usage_buckets GROUP BY provider, day_type, hour`)
	if err != nil {
		return nil, fmt.Errorf("read CPA usage_buckets: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var provider, dayType string
		var hour int
		var tokens float64
		if err := rows.Scan(&provider, &dayType, &hour, &tokens); err != nil {
			return nil, err
		}
		d, ok := dayTypeIndex(dayType)
		if !ok || hour < 0 || hour > 23 {
			continue
		}
		get(provider).tokens[d][hour] += tokens
	}
	return usage, rows.Err()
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

func printSeed(w io.Writer, provider, upstream string, u *cpaUsage, seed *seedProfile) {
	fmt.Fprintf(w, "%s -> %s: %d records over %d days\n", provider, upstream, u.records, u.days)
	fmt.Fprintf(w, "hour  %-8s %-8s\n", dayTypeNames[0], dayTypeNames[1])
	for h := range 24 {
		fmt.Fprintf(w, "%02d    %.4f   %.4f\n", h, seed.weights[0][h], seed.weights[1][h])
	}
}
