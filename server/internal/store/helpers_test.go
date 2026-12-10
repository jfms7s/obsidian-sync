package store_test

import (
	"errors"
	"testing"

	"github.com/jfms7s/obsidian-sync/server/internal/store"
)

// succeeds returns a function that fails the test if the call it is given
// returned an error and drops the result, so a call that must succeed can be
// written succeeds(t)(st.ListUsers(ctx)).
func succeeds(t testing.TB) func(any, error) {
	return func(_ any, err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
}

// noErr fails the test if err is not nil.
func noErr(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// expectNotFound fails unless err is store.ErrNotFound; what names the call.
func expectNotFound(t testing.TB, err error, what string) {
	t.Helper()
	if !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("%s: err = %v, want ErrNotFound", what, err)
	}
}

// insertChunk inserts c and fails unless it succeeds with the given inserted
// result.
func insertChunk(t testing.TB, st *store.Store, c store.Chunk, wantInserted bool) {
	t.Helper()
	inserted, err := st.InsertChunk(ctx, c)
	if err != nil || inserted != wantInserted {
		t.Fatalf("insert %s: inserted=%v err=%v, want inserted=%v", c.BlobKey, inserted, err, wantInserted)
	}
}

// expectUsage fails unless the user's used bytes are want.
func expectUsage(t testing.TB, st *store.Store, userID string, want int64) {
	t.Helper()
	if used, _ := st.UsageBytes(ctx, userID); used != want {
		t.Fatalf("usage = %d, want %d", used, want)
	}
}
