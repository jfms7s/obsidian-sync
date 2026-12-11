package store

import (
	"reflect"
	"strings"
	"testing"
)

func TestSplitStatements(t *testing.T) {
	src := "-- a comment\nCREATE TABLE a (\n    x INTEGER\n);\n\nCREATE INDEX a_x ON a (x);\n"
	got := splitStatements(src)
	want := []string{"CREATE TABLE a (\n    x INTEGER\n);", "CREATE INDEX a_x ON a (x);"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %q\nwant %q", got, want)
	}
}

// A last statement without its ';' is still run, not dropped.
func TestSplitStatementsKeepsAnUnterminatedLastStatement(t *testing.T) {
	got := splitStatements("CREATE TABLE a (x INTEGER);\nCREATE INDEX a_x ON a (x)\n")
	want := []string{"CREATE TABLE a (x INTEGER);", "CREATE INDEX a_x ON a (x)"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %q\nwant %q", got, want)
	}
}

// Two statements on one line would reach the driver as one Exec, which may
// run only the first, so the migration is rejected.
func TestCheckStatementsRejectsMergedStatements(t *testing.T) {
	for _, src := range []string{
		"CREATE TABLE a (x INTEGER); CREATE TABLE b (y INTEGER);\n",
		"CREATE TABLE a (x INTEGER); CREATE TABLE b (y INTEGER)\n",
	} {
		err := checkStatements("0009_x.sql", splitStatements(src))
		if err == nil || !strings.HasPrefix(err.Error(), "migration 0009_x.sql: each statement must end its own line with ';'") {
			t.Errorf("%q: err = %v, want the merged statement rejected", src, err)
		}
	}
	if err := checkStatements("0009_x.sql", splitStatements("CREATE TABLE a (x INTEGER);\n")); err != nil {
		t.Errorf("a single statement was rejected: %v", err)
	}
}
