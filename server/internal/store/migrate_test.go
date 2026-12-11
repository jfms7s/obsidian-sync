package store_test

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
)

func TestMigrateCreatesSchema(t *testing.T) {
	st, _ := storetest.New(t)
	for _, table := range []string{
		"users", "devices", "key_bundles", "vaults", "vault_members", "vault_keys",
		"files", "versions", "version_chunks", "chunks", "job_leases", "schema_migrations", "totp_recovery_codes",
	} {
		if !store.HasTable(t, st, table) {
			t.Errorf("table %s missing", table)
		}
	}
}

func TestMigrateIsIdempotent(t *testing.T) {
	st, _ := storetest.New(t)
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("second migrate: %v", err)
	}
	if n := store.AppliedMigrations(t, st); n != 4 {
		t.Fatalf("applied migrations = %d, want 4", n)
	}
}

// Two processes (obsync migrate and a starting server, say) may migrate one
// fresh database at the same time; both must succeed.
func TestMigrateConcurrently(t *testing.T) {
	for i := 0; i < 5; i++ {
		url := "file:" + filepath.Join(t.TempDir(), "meta.db")
		stores := make([]*store.Store, 2)
		for j := range stores {
			st, err := store.Open(context.Background(), store.Options{URL: url})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = st.Close() })
			stores[j] = st
		}
		errs := make([]error, len(stores))
		var wg sync.WaitGroup
		for j, st := range stores {
			wg.Add(1)
			go func() {
				defer wg.Done()
				errs[j] = st.Migrate(context.Background())
			}()
		}
		wg.Wait()
		for j, err := range errs {
			if err != nil {
				t.Fatalf("round %d: migrate %d: %v", i, j, err)
			}
		}
		if n := store.AppliedMigrations(t, stores[0]); n != 4 {
			t.Fatalf("applied migrations = %d, want 4", n)
		}
	}
}

// A migration that fails on an older database is rolled back whole: the
// schema stays at the last applied version and is not recorded as newer, so
// the next start tries it again.
func TestFailedMigrationLeavesTheOlderSchema(t *testing.T) {
	for _, tc := range []struct {
		name  string
		fault func(st *store.Store)
		want  string
	}{
		{"statement", func(st *store.Store) { store.ExecSQL(t, st, `CREATE TABLE job_runs (x INTEGER)`) },
			"migration 0004_orphan_candidates.sql: "},
		{"record", func(st *store.Store) { store.FailWrites(t, st, "INSERT ON schema_migrations") },
			"record migration 0004_orphan_candidates.sql: "},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := openFile(t, filepath.Join(t.TempDir(), "meta.db"))
			if err := store.MigrateUpTo(ctx, st, 3); err != nil {
				t.Fatal(err)
			}
			tc.fault(st)
			if err := st.Migrate(ctx); err == nil || !strings.HasPrefix(err.Error(), tc.want) {
				t.Fatalf("migrate: err = %v, want %q...", err, tc.want)
			}
			if n := store.AppliedMigrations(t, st); n != 3 {
				t.Fatalf("applied migrations = %d, want 3", n)
			}
			if store.HasTable(t, st, "orphan_candidates") {
				t.Fatal("orphan_candidates exists after the failed migration")
			}
		})
	}
}
