package auth_test

import (
	"strings"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/auth"
)

// RFC 6238 appendix B, SHA-1, with the 6-digit codes the apps show (the low
// six digits of the RFC's 8-digit values).
func TestTOTPRFC6238Vectors(t *testing.T) {
	secret := []byte("12345678901234567890")
	for _, tc := range []struct {
		unix int64
		code string
	}{
		{59, "287082"},
		{1111111109, "081804"},
		{1111111111, "050471"},
		{1234567890, "005924"},
		{2000000000, "279037"},
		{20000000000, "353130"},
	} {
		if got := auth.TOTPCode(secret, auth.TOTPStep(time.Unix(tc.unix, 0))); got != tc.code {
			t.Errorf("T=%d: code %s, want %s", tc.unix, got, tc.code)
		}
	}
}

// totpFixture is the RFC 6238 secret at a fixed time, with the code for any step.
type totpFixture struct {
	secret []byte
	now    time.Time
	cur    int64
}

func newTOTPFixture() totpFixture {
	now := time.Unix(1234567890, 0)
	return totpFixture{secret: []byte("12345678901234567890"), now: now, cur: auth.TOTPStep(now)}
}

func (f totpFixture) code(step int64) string { return auth.TOTPCode(f.secret, step) }

func (f totpFixture) verify(code string, last int64) (int64, bool) {
	return auth.VerifyTOTP(f.secret, code, f.now, last)
}

func TestVerifyTOTPWindowAndReplay(t *testing.T) {
	f := newTOTPFixture()
	t.Run("window", func(t *testing.T) { testTOTPWindow(t, f) })
	t.Run("replay", func(t *testing.T) { testTOTPReplay(t, f) })
	t.Run("malformed", func(t *testing.T) { testTOTPMalformed(t, f) })
}

func testTOTPWindow(t *testing.T, f totpFixture) {
	for _, d := range []int64{-1, 0, 1} {
		step, ok := f.verify(f.code(f.cur+d), 0)
		if !ok || step != f.cur+d {
			t.Errorf("step %+d: ok=%v step=%d", d, ok, step)
		}
	}
	for _, d := range []int64{-2, 2, 10} {
		if _, ok := f.verify(f.code(f.cur+d), 0); ok {
			t.Errorf("step %+d accepted; only one step either side is", d)
		}
	}
}

// A step at or below the last accepted one is a replay.
func testTOTPReplay(t *testing.T, f totpFixture) {
	if _, ok := f.verify(f.code(f.cur), f.cur); ok {
		t.Error("the last accepted step was accepted again")
	}
	if _, ok := f.verify(f.code(f.cur-1), f.cur); ok {
		t.Error("an older step was accepted after a newer one")
	}
	if step, ok := f.verify(f.code(f.cur+1), f.cur); !ok || step != f.cur+1 {
		t.Error("the next step was refused")
	}
}

func testTOTPMalformed(t *testing.T, f totpFixture) {
	for _, bad := range []string{"", "12345", "1234567", "abcdef", "２８７０８２", "+12345"} {
		if _, ok := f.verify(bad, 0); ok {
			t.Errorf("%q accepted", bad)
		}
	}
	// Spaces, as apps show the code ("123 456") or as a paste brings them, are fine.
	c := f.code(f.cur)
	if _, ok := f.verify(" "+c[:3]+" "+c[3:]+" ", 0); !ok {
		t.Error("a code written with spaces was refused")
	}
}

func TestTOTPSecretAndURI(t *testing.T) {
	s, err := auth.NewTOTPSecret()
	if err != nil {
		t.Fatal(err)
	}
	if len(s) != 20 {
		t.Fatalf("secret is %d bytes, want 20 (160 bits)", len(s))
	}
	b32 := auth.TOTPSecretText(s)
	if len(b32) != 32 || strings.ContainsAny(b32, "=") {
		t.Fatalf("secret text %q", b32)
	}
	uri := auth.TOTPURI("alice@example.com", s)
	want := "otpauth://totp/obsync:alice@example.com?algorithm=SHA1&digits=6&issuer=obsync&period=30&secret=" + b32
	if uri != want {
		t.Fatalf("uri = %s\nwant  %s", uri, want)
	}
}
