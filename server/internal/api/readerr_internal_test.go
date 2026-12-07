package api

import (
	"errors"
	"io"
	"strings"
	"testing"
	"testing/iotest"
)

// readErrReader keeps a blob's read error for getChunk, but not the io.EOF
// that ends every complete read, nor the nil of a read that went fine.
func TestReadErrReaderKeepsOnlyRealErrors(t *testing.T) {
	src := &readErrReader{r: strings.NewReader("chunk")}
	if data, err := io.ReadAll(src); err != nil || string(data) != "chunk" || src.err != nil {
		t.Fatalf("complete read: %q, err %v, kept %v", data, err, src.err)
	}

	injected := errors.New("disk read failed")
	src = &readErrReader{r: io.MultiReader(strings.NewReader("ch"), iotest.ErrReader(injected))}
	buf := make([]byte, 2)
	if n, err := src.Read(buf); n != 2 || err != nil || src.err != nil {
		t.Fatalf("first read: %d, err %v, kept %v", n, err, src.err)
	}
	if _, err := src.Read(buf); !errors.Is(err, injected) || !errors.Is(src.err, injected) {
		t.Fatalf("failing read: err %v, kept %v", err, src.err)
	}
}
