package quota_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	_ "modernc.org/sqlite"

	"github.com/jonmast/bifrost-meridian/quota-service/internal/quota"
)

// writeCPAFixture writes a small CPA Manager Plus usage database (UTC days):
//   - claude: 30 days, two successful requests an hour, weekday tokens rising
//     with the hour (hour h carries 100*(h+1)), weekend flat at 100; the
//     tokens are split across uncached input, output and reasoning, with
//     cached tokens and a huge failed request on top that must not count
//   - opencode-go: 5 records split across its old and new provider names,
//     under the floor
//   - codex: plenty of records, not an Upstream
func writeCPAFixture(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "usage.sqlite")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE usage_events (
		id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT, timestamp_ms INTEGER NOT NULL,
		failed INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER, cached_tokens INTEGER,
		normalized_uncached_input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER)`); err != nil {
		t.Fatal(err)
	}
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	insert := func(provider string, at time.Time, failed int, uncached, output, reasoning int) {
		if _, err := tx.Exec(`INSERT INTO usage_events
			(provider, timestamp_ms, failed, input_tokens, cached_tokens, normalized_uncached_input_tokens, output_tokens, reasoning_tokens)
			VALUES (?,?,?,?,?,?,?,?)`,
			provider, at.UnixMilli(), failed, uncached+5000, 5000, uncached, output, reasoning); err != nil {
			t.Fatal(err)
		}
	}
	first := time.Date(2026, 7, 1, 0, 0, 0, 0, time.UTC)
	for d := range 30 {
		day := first.AddDate(0, 0, d)
		weekend := day.Weekday() == time.Saturday || day.Weekday() == time.Sunday
		for h := range 24 {
			tokens := 100
			if !weekend {
				tokens = 100 * (h + 1)
			}
			at := day.Add(time.Duration(h)*time.Hour + 30*time.Minute)
			insert("claude", at, 0, tokens/4, tokens-tokens/4-3, 3)
			insert("claude", at.Add(time.Minute), 0, 0, 0, tokens)
			insert("claude", at.Add(2*time.Minute), 1, 1_000_000, 1_000_000, 1_000_000)
			insert("codex", at, 0, 500, 0, 0)
		}
	}
	for h := range 5 {
		provider := "opencode-go"
		if h < 3 {
			provider = "openai-compatible-opencode go"
		}
		insert(provider, first.Add(time.Duration(9+h)*time.Hour), 0, 1000, 0, 0)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	return path
}

func importCPA(t *testing.T, sqlitePath, dsn string) string {
	t.Helper()
	var out bytes.Buffer
	if err := quota.ImportCPA(context.Background(), []string{"--sqlite", sqlitePath, "--dsn", dsn, "--tz", "UTC"}, &out); err != nil {
		t.Fatalf("import-cpa: %v\n%s", err, out.String())
	}
	return out.String()
}

func seedRows(t *testing.T, dsn string) map[string]int {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	rows, err := conn.Query(ctx, `SELECT upstream, count(*) FROM profile_seed GROUP BY upstream`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	counts := map[string]int{}
	for rows.Next() {
		var upstream string
		var n int
		if err := rows.Scan(&upstream, &n); err != nil {
			t.Fatal(err)
		}
		counts[upstream] = n
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return counts
}

func TestImportCPAPrintsShapeAndSeedsOnlyEligibleUpstreams(t *testing.T) {
	dsn, _ := newDatabase(t)
	fixture := writeCPAFixture(t)

	out := importCPA(t, fixture, dsn)
	for _, want := range []string{
		"claude: 1440 records over 30 days",
		"00    0.0033   0.0417", // weekday 1/300, weekend 1/24
		"23    0.0800   0.0417", // weekday 24/300
		"opencode-go: skipped, 5 records (under 20)",
		"codex: ignored",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output missing %q:\n%s", want, out)
		}
	}
	if got := seedRows(t, dsn); len(got) != 1 || got["claude"] != 48 {
		t.Fatalf("seed rows = %v, want only claude with 48", got)
	}

	// Re-running replaces instead of duplicating.
	if again := importCPA(t, fixture, dsn); again != out {
		t.Fatalf("re-run printed a different shape:\n%s", again)
	}
	if got := seedRows(t, dsn); len(got) != 1 || got["claude"] != 48 {
		t.Fatalf("seed rows after re-run = %v, want only claude with 48", got)
	}
}

func TestImportCPARejectsUnknownTimeZone(t *testing.T) {
	var out bytes.Buffer
	args := []string{"--sqlite", "x.db", "--dsn", "x", "--tz", "Mars/Olympus"}
	if err := quota.ImportCPA(context.Background(), args, &out); err == nil {
		t.Fatal("want an error for an unknown time zone")
	}
}

func TestImportCPARequiresFlags(t *testing.T) {
	var out bytes.Buffer
	if err := quota.ImportCPA(context.Background(), []string{"--sqlite", "x.db"}, &out); err == nil {
		t.Fatal("want an error without --dsn")
	}
}

func TestSeedShapesProjectionUntilTwentyOneNativeDays(t *testing.T) {
	now := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)
	reset5h := now.Add(150 * time.Minute) // half the 5h window elapsed
	dsn, _ := newDatabase(t)
	importCPA(t, writeCPAFixture(t), dsn)

	h := start(t, dsn, meridianReturning(0.8, 0.2, reset5h, now.Add(84*time.Hour)))
	h.eventually(t, hasWindows)

	seeded := seededWindows(t, h)
	fast := seeded["5h"]
	if !fast.Seeded || str(fast.Confidence) != "medium" {
		t.Fatalf("5h seeded = %v, confidence = %s; want true, medium (31 days capped while seeded)", fast.Seeded, str(fast.Confidence))
	}
	// Uniform pace would hit 100% exactly 37.5 min from now; the seed's
	// hour-rising weekday shape moves that.
	if uniform := now.Add(37*time.Minute + 30*time.Second); fast.ProjectedExhaustion == nil || fast.ProjectedExhaustion.Equal(uniform) {
		t.Fatalf("5h projected_exhaustion = %v, want a non-uniform projection", fast.ProjectedExhaustion)
	}
	if !seeded["7d"].Seeded {
		t.Fatal("7d not seeded: one seed shape serves every window")
	}

	// 21 native distinct days: the seed weight reaches 0.
	seedHistory(t, h, 20)
	week := seededWindows(t, h)["7d"]
	if week.Seeded || str(week.Confidence) != "high" {
		t.Fatalf("7d after 21 native days: seeded = %v, confidence = %s; want false, high", week.Seeded, str(week.Confidence))
	}
}

type seededWindow struct {
	projectedWindow
	Seeded bool `json:"seeded"`
}

func seededWindows(t *testing.T, h *harness) map[string]seededWindow {
	t.Helper()
	var body struct {
		Upstreams map[string]struct {
			Windows map[string]seededWindow `json:"windows"`
		} `json:"upstreams"`
	}
	resp, err := http.Get(h.api.URL + "/v1/quota")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	return body.Upstreams["claude"].Windows
}
