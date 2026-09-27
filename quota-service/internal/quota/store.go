package quota

import (
	"context"
	"embed"
	"fmt"
	"io/fs"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// migrationLockID serialises concurrent migrators (e.g. overlapping rollouts).
const migrationLockID = 0x71756f7461 // "quota"

// Sample is one observation of one Quota window.
type Sample struct {
	Upstream    string
	Window      string
	ObservedAt  time.Time
	Utilization float64
	ResetsAt    *time.Time
}

type store struct {
	pool *pgxpool.Pool
}

func openStore(ctx context.Context, dsn string) (*store, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("parse database URL: %w", err)
	}
	cfg.MaxConns = 3
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return &store{pool: pool}, nil
}

// migrate applies every embedded migration not yet recorded in schema_migrations.
func (s *store) migrate(ctx context.Context) error {
	names, err := fs.Glob(migrationsFS, "migrations/*.sql")
	if err != nil {
		return err
	}
	sort.Strings(names)

	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, migrationLockID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (
			name text PRIMARY KEY,
			applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
			return err
		}
		for _, name := range names {
			tag, err := tx.Exec(ctx, `INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING`, name)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				continue
			}
			sql, err := migrationsFS.ReadFile(name)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, string(sql)); err != nil {
				return fmt.Errorf("migration %s: %w", name, err)
			}
		}
		return nil
	})
}

func (s *store) insert(ctx context.Context, samples []Sample) error {
	rows := make([][]any, len(samples))
	for i, smp := range samples {
		rows[i] = []any{smp.Upstream, smp.Window, smp.ObservedAt, smp.Utilization, smp.ResetsAt}
	}
	_, err := s.pool.CopyFrom(ctx, pgx.Identifier{"samples"},
		[]string{"upstream", "window", "observed_at", "utilization", "resets_at"},
		pgx.CopyFromRows(rows))
	return err
}

// latest returns the newest sample per (upstream, window).
func (s *store) latest(ctx context.Context) ([]Sample, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT DISTINCT ON (upstream, "window") upstream, "window", observed_at, utilization, resets_at
		FROM samples
		ORDER BY upstream, "window", observed_at DESC`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Sample, error) {
		var smp Sample
		err := r.Scan(&smp.Upstream, &smp.Window, &smp.ObservedAt, &smp.Utilization, &smp.ResetsAt)
		return smp, err
	})
}

func (s *store) ping(ctx context.Context) error {
	return s.pool.Ping(ctx)
}

func (s *store) close() {
	s.pool.Close()
}
