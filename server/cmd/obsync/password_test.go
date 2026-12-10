package main

import (
	"errors"
	"io"
	"os"
	"strings"
	"testing"
)

// fakeTerminal makes stdin look like a terminal that answers each prompt with
// the next entry of answers (an error entry fails that prompt).
func fakeTerminal(t *testing.T, answers ...any) {
	t.Helper()
	oldIs, oldRead := isTerminal, readPassword
	t.Cleanup(func() { isTerminal, readPassword = oldIs, oldRead })
	isTerminal = func(int) bool { return true }
	readPassword = func(int) ([]byte, error) {
		a := answers[0]
		answers = answers[1:]
		if err, ok := a.(error); ok {
			return nil, err
		}
		return []byte(a.(string)), nil
	}
}

func TestPasswordInputReadsStdinWhenNotATerminal(t *testing.T) {
	for _, args := range [][]string{{"user", "create"}, {"user", "set-password"}, {"user", "list"}, {"user"}, nil} {
		r, err := passwordInput(args)
		if err != nil || r != io.Reader(os.Stdin) {
			t.Errorf("%v: reader = %v, err = %v; want os.Stdin", args, r, err)
		}
	}
}

func TestPasswordInputSkipsPromptForOtherCommandsOnATerminal(t *testing.T) {
	fakeTerminal(t) // any prompt would panic: no answers
	for _, args := range [][]string{{"user", "list"}, {"user", "delete"}, {"user"}, nil} {
		r, err := passwordInput(args)
		if err != nil || r != io.Reader(os.Stdin) {
			t.Errorf("%v: reader = %v, err = %v; want os.Stdin", args, r, err)
		}
	}
}

func TestPasswordInputPromptsTwiceOnATerminal(t *testing.T) {
	for _, sub := range []string{"create", "set-password"} {
		fakeTerminal(t, "s3cret", "s3cret")
		r, err := passwordInput([]string{"user", sub})
		if err != nil {
			t.Fatalf("%s: %v", sub, err)
		}
		got, _ := io.ReadAll(r)
		if string(got) != "s3cret\n" {
			t.Errorf("%s: stdin = %q, want the password and a newline", sub, got)
		}
	}
}

func TestPasswordInputRejectsMismatch(t *testing.T) {
	fakeTerminal(t, "one", "two")
	_, err := passwordInput([]string{"user", "create"})
	if err == nil || !strings.Contains(err.Error(), "passwords do not match") {
		t.Fatalf("err = %v", err)
	}
}

func TestPasswordInputReportsReadFailures(t *testing.T) {
	boom := errors.New("boom")
	for name, answers := range map[string][]any{
		"first prompt":  {boom},
		"second prompt": {"one", boom},
	} {
		fakeTerminal(t, answers...)
		if _, err := passwordInput([]string{"user", "create"}); !errors.Is(err, boom) {
			t.Errorf("%s: err = %v, want boom", name, err)
		}
	}
}
