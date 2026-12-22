package migrations

import (
	"context"
	"embed"

	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed *.sql
var files embed.FS

// Apply creates the pilot schema on server startup. The migration is idempotent.
func Apply(ctx context.Context, db *pgxpool.Pool) error {
	// ReadDir returns the numbered migrations in filename order.
	entries, err := files.ReadDir(".")
	if err != nil {
		return err
	}
	for _, entry := range entries {
		schema, err := files.ReadFile(entry.Name())
		if err != nil {
			return err
		}
		if _, err := db.Exec(ctx, string(schema)); err != nil {
			return err
		}
	}
	return nil
}
