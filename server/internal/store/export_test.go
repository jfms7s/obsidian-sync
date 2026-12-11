package store

import (
	"context"
	"database/sql"
	"fmt"
	"sync/atomic"
	"testing"
)

// DBStats exposes the pool statistics to the external tests.
func DBStats(s *Store) sql.DBStats { return s.db.Stats() }

// PragmaInt reads an integer pragma on the store's connection.
func PragmaInt(ctx context.Context, s *Store, name string) (int64, error) {
	var v int64
	err := s.db.QueryRowContext(ctx, "PRAGMA "+name).Scan(&v)
	return v, err
}

// HasTable reports whether a table exists, failing tb if the query fails.
func HasTable(tb testing.TB, s *Store, name string) bool {
	tb.Helper()
	var n int
	if err := s.db.QueryRowContext(context.Background(),
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?`, name).Scan(&n); err != nil {
		tb.Fatalf("look up table %s: %v", name, err)
	}
	return n == 1
}

// AppliedMigrations counts applied migrations, failing tb if the query fails.
func AppliedMigrations(tb testing.TB, s *Store) int {
	tb.Helper()
	var n int
	if err := s.db.QueryRowContext(context.Background(), `SELECT COUNT(*) FROM schema_migrations`).Scan(&n); err != nil {
		tb.Fatalf("count migrations: %v", err)
	}
	return n
}

// AddMember makes userID a member of vaultID with role, as sharing will.
func AddMember(tb testing.TB, s *Store, vaultID, userID, role string) {
	tb.Helper()
	if _, err := s.db.ExecContext(context.Background(),
		`INSERT INTO vault_members (vault_id, user_id, role) VALUES (?, ?, ?)`, vaultID, userID, role); err != nil {
		tb.Fatalf("add member: %v", err)
	}
}

// DriverName is the database/sql driver the store opens.
const DriverName = driverName

// BundledSQLiteVersion is the SQLite version the driver ships.
const BundledSQLiteVersion = bundledSQLiteVersion

// MigrateUpTo applies the migrations up to version, as an older binary would.
func MigrateUpTo(ctx context.Context, s *Store, version int) error { return s.migrate(ctx, version) }

// CountRows counts a table's rows, failing tb if the query fails.
func CountRows(tb testing.TB, s *Store, table string) int {
	tb.Helper()
	var n int
	if err := s.db.QueryRowContext(context.Background(), `SELECT COUNT(*) FROM `+table).Scan(&n); err != nil {
		tb.Fatalf("count %s: %v", table, err)
	}
	return n
}

// ExecSQL runs query on the store's connection, failing tb if it fails.
func ExecSQL(tb testing.TB, s *Store, query string) {
	tb.Helper()
	if _, err := s.db.ExecContext(context.Background(), query); err != nil {
		tb.Fatalf("exec %q: %v", query, err)
	}
}

// InjectedFailure is the error message of a write FailWrites makes fail.
const InjectedFailure = "injected failure"

var faultTriggers atomic.Int64

// FailWrites makes every write matching event fail with InjectedFailure, as a
// full disk or an I/O error would. event is a trigger event, such as
// "INSERT ON vault_members" or "UPDATE ON vaults WHEN NEW.seq != OLD.seq".
func FailWrites(tb testing.TB, s *Store, event string) {
	tb.Helper()
	ExecSQL(tb, s, fmt.Sprintf(`CREATE TRIGGER fail_%d BEFORE %s BEGIN SELECT RAISE(ABORT, '%s'); END`,
		faultTriggers.Add(1), event, InjectedFailure))
}

// LastChunkActivityQuery is the query LastChunkActivity runs.
const LastChunkActivityQuery = lastChunkActivityQuery

// QueryPlan returns the details of EXPLAIN QUERY PLAN for query, joined by
// newlines, failing tb if the query fails.
func QueryPlan(tb testing.TB, s *Store, query string, args ...any) string {
	tb.Helper()
	rows, err := s.db.QueryContext(context.Background(), "EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		tb.Fatalf("explain: %v", err)
	}
	defer rows.Close()
	var plan string
	for rows.Next() {
		var id, parent, notUsed int
		var detail string
		if err := rows.Scan(&id, &parent, &notUsed, &detail); err != nil {
			tb.Fatalf("explain: %v", err)
		}
		plan += detail + "\n"
	}
	if err := rows.Err(); err != nil {
		tb.Fatalf("explain: %v", err)
	}
	return plan
}
