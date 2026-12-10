package admin_test

import (
	"strings"
	"testing"

	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
)

func TestUserTOTPStatusAndDisable(t *testing.T) {
	c := newCLIEnv(t)
	u := storetest.SeedUser(t, c.st, "alice")

	wantOutput(t, c.mustRun("", "user", "totp", "status", "--username", "alice"), "two-step sign-in is off for alice")

	if err := c.st.EnableTOTP(ctx, u.ID, []byte("secret"), 1, [][]byte{[]byte("a"), []byte("b")}); err != nil {
		t.Fatal(err)
	}
	out := c.mustRun("", "user", "totp", "status", "--username", "alice")
	wantOutput(t, out, "two-step sign-in is on for alice (2 recovery codes left)")
	if strings.Contains(out, "secret") {
		t.Fatalf("status shows the secret: %q", out)
	}

	wantOutput(t, c.mustRun("", "user", "totp", "disable", "--username", "alice"), "two-step sign-in turned off for alice")
	if got, _ := c.st.TOTP(ctx, u.ID); got.Secret != nil || got.RecoveryLeft != 0 {
		t.Fatalf("after disable = %+v", got)
	}

	c.wantErrors(map[string][]string{
		"no verb":      {"user", "totp"},
		"unknown verb": {"user", "totp", "enable", "--username", "alice"},
		"no username":  {"user", "totp", "status"},
		"unknown user": {"user", "totp", "disable", "--username", "mallory"},
	})
}
