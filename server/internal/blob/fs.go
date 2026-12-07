package blob

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// tempPrefix names in-flight Put files. Valid keys never start with '.', so
// no published blob can match it.
const tempPrefix = ".tmp-"

// FS stores blobs as files under a root directory. It is single-node only:
// it and SweepTemp assume one server owns root, so clustered deployments use
// object storage (blob_backend "s3") instead; config.Validate enforces this.
type FS struct {
	root string
	// durable holds the directories whose entries, up to root, are known to
	// be on disk: a Put into one fsyncs only that directory.
	durable sync.Map               // string → struct{}
	syncDir func(dir string) error // fsyncs dir; tests replace it
}

// NewFS creates root if needed. It does not scan the tree; stale temp files
// are removed by SweepTemp, which the maintenance runner calls.
func NewFS(root string) (*FS, error) {
	if err := os.MkdirAll(root, 0o750); err != nil {
		return nil, fmt.Errorf("create blob dir: %w", err)
	}
	return &FS{root: root, syncDir: syncDir}, nil
}

// SweepTemp removes temp files last modified more than olderThan ago. They
// are left by Puts interrupted by a crash, which chunk GC never sees because
// they have no database row. olderThan must exceed how long a Put can go
// without writing, or a Put still running (possibly in another process) loses
// its file. Walking the tree is O(blobs), so this belongs in periodic
// maintenance rather than on every start.
//
// It stops with ctx's error when ctx ends. Otherwise only failure to read the
// root itself is an error; unreadable subtrees and failed removals are skipped.
func (f *FS) SweepTemp(ctx context.Context, olderThan time.Duration) (removed int, err error) {
	cutoff := time.Now().Add(-olderThan)
	err = f.walkFiles(ctx, func(p string, d fs.DirEntry) error {
		if !strings.HasPrefix(d.Name(), tempPrefix) {
			return nil
		}
		if info, err := d.Info(); err == nil && info.ModTime().Before(cutoff) {
			// Removing by path during the walk is safe: only the server user can
			// write the blob tree (created 0750; by default under the 0700 data
			// dir), so nothing else can swap a path under it.
			if os.Remove(p) == nil {
				removed++
			}
		}
		return nil
	})
	if err != nil {
		return removed, fmt.Errorf("sweep blob temp files: %w", err)
	}
	return removed, nil
}

// WalkKeys calls fn with the key of each blob whose file was last modified
// more than olderThan ago. Temp files and files whose path is not a valid key
// are skipped. A blob's modification time is when its Put last wrote to it
// (the rename that publishes it keeps it). fn may delete the key it is given
// or keys it was given before; the walk ends with fn's error if it returns
// one. Like SweepTemp it is O(blobs) and stops with ctx's error when ctx
// ends; unreadable subtrees are skipped.
func (f *FS) WalkKeys(ctx context.Context, olderThan time.Duration, fn func(key string) error) error {
	cutoff := time.Now().Add(-olderThan)
	err := f.walkFiles(ctx, func(p string, d fs.DirEntry) error {
		if strings.HasPrefix(d.Name(), tempPrefix) {
			return nil
		}
		rel, err := filepath.Rel(f.root, p)
		if err != nil {
			return nil
		}
		key := filepath.ToSlash(rel)
		if !ValidKey(key) {
			return nil
		}
		info, err := d.Info()
		if err != nil || !info.ModTime().Before(cutoff) {
			return nil // gone since the directory was read, or young
		}
		return fn(key)
	})
	if err != nil {
		return fmt.Errorf("walk blob keys: %w", err)
	}
	return nil
}

// walkFiles calls fn for each regular file under root, stopping with ctx's
// error when ctx ends or with fn's error. Only failure to read the root
// itself is an error; unreadable subtrees are skipped.
func (f *FS) walkFiles(ctx context.Context, fn func(p string, d fs.DirEntry) error) error {
	return filepath.WalkDir(f.root, func(p string, d fs.DirEntry, err error) error {
		if cerr := ctx.Err(); cerr != nil {
			return cerr
		}
		if err != nil {
			if p == f.root {
				return err
			}
			if d != nil && d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		return fn(p, d)
	})
}

func (f *FS) path(key string) (string, error) {
	if !ValidKey(key) {
		return "", fmt.Errorf("invalid blob key %q", key)
	}
	return filepath.Join(f.root, filepath.FromSlash(key)), nil
}

// Path is the file that holds key's blob, for tools that work on the files
// themselves (obsync admin export links them into a backup).
func (f *FS) Path(key string) (string, error) { return f.path(key) }

func (f *FS) Put(ctx context.Context, key string, r io.Reader) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p, err := f.path(key)
	if err != nil {
		return err
	}
	dir := filepath.Dir(p)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return fmt.Errorf("create blob dir: %w", err)
	}
	tmp, err := os.CreateTemp(dir, tempPrefix+"*")
	if err != nil {
		return fmt.Errorf("create temp blob: %w", err)
	}
	cleanup := func() { tmp.Close(); os.Remove(tmp.Name()) }
	if _, err := io.Copy(tmp, r); err != nil {
		cleanup()
		return fmt.Errorf("write blob: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return fmt.Errorf("sync blob: %w", err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmp.Name())
		return fmt.Errorf("close blob: %w", err)
	}
	if err := os.Rename(tmp.Name(), p); err != nil {
		os.Remove(tmp.Name())
		return fmt.Errorf("publish blob: %w", err)
	}
	// The caller records the blob in the database as soon as Put returns, so
	// the rename (and any directories MkdirAll created) must survive a crash.
	if err := f.syncDirs(dir); err != nil {
		return fmt.Errorf("sync blob dir: %w", err)
	}
	return nil
}

// syncDirs fsyncs dir, which makes the blob's new entry durable. The first
// time this FS writes into dir it also fsyncs each parent up to and
// including the root, since MkdirAll may have just created dir or its
// parents (here or in a concurrent Put); after that dir's own entry is known
// to be durable and only dir needs a sync. This relies on obsync never
// removing a blob directory (Delete removes files only).
func (f *FS) syncDirs(dir string) error {
	dir = filepath.Clean(dir)
	if err := f.syncDir(dir); err != nil {
		return err
	}
	if _, ok := f.durable.Load(dir); ok {
		return nil
	}
	root := filepath.Clean(f.root)
	for d := dir; d != root && d != filepath.Dir(d); {
		d = filepath.Dir(d)
		if err := f.syncDir(d); err != nil {
			return err
		}
	}
	f.durable.Store(dir, struct{}{})
	return nil
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	if err := d.Sync(); err != nil {
		d.Close()
		return err
	}
	return d.Close()
}

func (f *FS) Get(ctx context.Context, key string) (io.ReadCloser, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p, err := f.path(key)
	if err != nil {
		return nil, err
	}
	file, err := os.Open(p)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("open blob: %w", err)
	}
	// A key that is a prefix of other keys names a directory, which opens
	// fine but fails on Read.
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, fmt.Errorf("stat blob: %w", err)
	}
	if !info.Mode().IsRegular() {
		file.Close()
		return nil, ErrNotFound
	}
	return file, nil
}

func (f *FS) Delete(ctx context.Context, key string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p, err := f.path(key)
	if err != nil {
		return err
	}
	if err := os.Remove(p); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("delete blob: %w", err)
	}
	return nil
}

func (f *FS) Ping(_ context.Context) error {
	info, err := os.Stat(f.root)
	if err != nil {
		return fmt.Errorf("blob dir: %w", err)
	}
	if !info.IsDir() {
		return fmt.Errorf("blob dir %s is not a directory", f.root)
	}
	return nil
}
