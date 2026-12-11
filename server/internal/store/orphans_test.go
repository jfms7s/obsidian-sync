package store_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
)

func TestOrphanCandidates(t *testing.T) {
	st, _ := storetest.New(t)
	t0 := time.UnixMilli(1_700_000_000_000).UTC()
	// More keys than one query takes.
	keys := make([]string, 1100)
	for i := range keys {
		keys[i] = fmt.Sprintf("v/%04d", i)
	}
	expectRecorded(t, st, keys, t0)

	// The same holder seeing a key again keeps when it first saw it; another
	// holder starts the wait over.
	t1 := t0.Add(25 * time.Hour)
	expectHolderRules(t, st, keys, t0, t1)

	// Candidates not seen since t1 are forgotten; so are dropped ones.
	expectDropped(t, st, keys, t1)
}

// expectRecorded records the first 1000 keys as seen by a at t0 and checks the
// count and what a lookup of all the keys finds.
func expectRecorded(t *testing.T, st *store.Store, keys []string, t0 time.Time) {
	t.Helper()
	noErr(t, st.RecordOrphanCandidates(ctx, keys[:1000], "a", t0))
	if n, err := st.CountOrphanCandidates(ctx); err != nil || n != 1000 {
		t.Fatalf("count = %d, err %v; want 1000", n, err)
	}
	got, err := st.OrphanCandidates(ctx, keys)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1000 {
		t.Fatalf("%d candidates found, want 1000", len(got))
	}
	if c := got[keys[999]]; !c.FirstSeen.Equal(t0) || c.SeenBy != "a" {
		t.Fatalf("candidate = %+v, want first seen %v by a", c, t0)
	}
	if _, ok := got[keys[1000]]; ok {
		t.Fatal("a key never recorded is a candidate")
	}
}

// expectHolderRules records keys again at t1, two by a and one by b, and
// checks which first-seen time and holder each ends up with.
func expectHolderRules(t *testing.T, st *store.Store, keys []string, t0, t1 time.Time) {
	t.Helper()
	noErr(t, st.RecordOrphanCandidates(ctx, []string{keys[0], keys[1]}, "a", t1))
	noErr(t, st.RecordOrphanCandidates(ctx, []string{keys[2]}, "b", t1))
	got, err := st.OrphanCandidates(ctx, keys[:3])
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]store.OrphanCandidate{keys[0]: {t0, "a"}, keys[1]: {t0, "a"}, keys[2]: {t1, "b"}}
	for k, w := range want {
		if c := got[k]; !c.FirstSeen.Equal(w.FirstSeen) || c.SeenBy != w.SeenBy {
			t.Errorf("%s = %+v, want %+v", k, c, w)
		}
	}
}

// expectDropped forgets the candidates not seen since t1 and a dropped one,
// and checks that only keys 0 and 2 are left.
func expectDropped(t *testing.T, st *store.Store, keys []string, t1 time.Time) {
	t.Helper()
	n, err := st.DropOrphanCandidatesSeenBefore(ctx, t1)
	if err != nil || n != 997 {
		t.Fatalf("dropped %d unseen, err %v; want 997", n, err)
	}
	noErr(t, st.DropOrphanCandidates(ctx, []string{keys[1], "never-recorded"}))
	got, err := st.OrphanCandidates(ctx, keys)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[keys[0]].SeenBy != "a" || got[keys[2]].SeenBy != "b" {
		t.Fatalf("left = %v, want %s and %s", got, keys[0], keys[2])
	}
}

func TestClaimJobRun(t *testing.T) {
	st, _ := storetest.New(t)
	t0 := time.UnixMilli(1_700_000_000_000).UTC()
	for i, step := range []struct {
		at   time.Duration
		want bool
	}{
		{0, true},                  // never ran
		{time.Hour, false},         // too soon
		{23 * time.Hour, false},    // still too soon
		{24 * time.Hour, true},     // a day after the first run
		{30 * time.Hour, false},    // six hours after the last one
		{-time.Hour, true},         // the clock was set back by more than a day
		{-30 * time.Minute, false}, // and runs from there
	} {
		ok, err := st.ClaimJobRun(ctx, "sweep", t0.Add(step.at), 24*time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		if ok != step.want {
			t.Fatalf("step %d (%s): claimed %v, want %v", i, step.at, ok, step.want)
		}
	}
	// Each job has its own time.
	if ok, err := st.ClaimJobRun(ctx, "other", t0, 24*time.Hour); err != nil || !ok {
		t.Fatalf("other job: claimed %v, err %v", ok, err)
	}
}

// Recording no keys is a no-op, not an error.
func TestRecordNoOrphanCandidates(t *testing.T) {
	st, _ := storetest.New(t)
	noErr(t, st.RecordOrphanCandidates(ctx, nil, "a", time.Now()))
	if n, err := st.CountOrphanCandidates(ctx); n != 0 || err != nil {
		t.Fatalf("candidates = %d, err %v; want 0", n, err)
	}
}
