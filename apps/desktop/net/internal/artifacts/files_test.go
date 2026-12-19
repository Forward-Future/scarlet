package artifacts

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func contents(t *testing.T, path, want string) {
	t.Helper()
	b, err := os.ReadFile(path)
	must(t, err)
	if string(b) != want {
		t.Fatalf("got %q, want %q", b, want)
	}
}

func TestRoundTripAndCleanup(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join("frames", "one.png")
	for _, value := range []string{"first", "second\x00frame"} {
		must(t, Run([]string{"write", root, path, strconv.Itoa(len(value))}, strings.NewReader(value), io.Discard))
		var out bytes.Buffer
		must(t, Run([]string{"read", root, path}, nil, &out))
		if out.String() != value {
			t.Fatalf("wrong contents %q", out.Bytes())
		}
	}
	must(t, os.WriteFile(filepath.Join(root, "keep"), []byte("export"), 0600))
	must(t, Run([]string{"clean", root}, strings.NewReader(`["keep"]`), io.Discard))
	contents(t, filepath.Join(root, "keep"), "export")
	if _, err := os.Stat(filepath.Join(root, "frames")); !os.IsNotExist(err) {
		t.Fatal("scratch directory remains")
	}
}

// Macs and Windows PCs open one folder under either spelling, so both exports are in it.
func TestCleanupKeepsExportsWhenAFolderIsSpelledTwoWays(t *testing.T) {
	root := t.TempDir()
	kept := []string{filepath.Join("Exports", "a.otio"), filepath.Join("exports", "b.srt")}
	for _, path := range append(kept, filepath.Join("exports", "scratch.png")) {
		must(t, Run([]string{"write", root, path, "4"}, strings.NewReader("edit"), io.Discard))
	}
	if folders, err := os.ReadDir(root); err != nil || len(folders) != 1 {
		t.Skip("this disk keeps the two spellings apart")
	}
	keep, err := json.Marshal(kept)
	must(t, err)
	must(t, Run([]string{"clean", root}, bytes.NewReader(keep), io.Discard))
	for _, path := range kept {
		contents(t, filepath.Join(root, path), "edit")
	}
	if _, err := os.Stat(filepath.Join(root, "exports", "scratch.png")); !os.IsNotExist(err) {
		t.Fatal("scratch file remains")
	}
}

func TestRefuseLinksAndInvalidNames(t *testing.T) {
	root, other := t.TempDir(), t.TempDir()
	original := filepath.Join(other, "original")
	must(t, os.WriteFile(original, []byte("unchanged"), 0600))
	must(t, os.Link(original, filepath.Join(root, "second")))
	if Run([]string{"read", root, "second"}, nil, io.Discard) == nil {
		t.Fatal("read multiply linked file")
	}
	must(t, Run([]string{"write", root, "second", "3"}, strings.NewReader("new"), io.Discard))
	for _, path := range []string{original, "..", ".private", filepath.Join("frames", ".private")} {
		if Run([]string{"write", root, path, "3"}, strings.NewReader("new"), io.Discard) == nil {
			t.Fatal("accepted", path)
		}
	}
	contents(t, original, "unchanged")
}

// Replace the parent after opening it, with no timing assumptions. A pinned
// read must see the original file. A new operation must refuse the link.
func TestReplacedParent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows holds the directory against rename while open")
	}
	root, other := t.TempDir(), t.TempDir()
	frames := filepath.Join(root, "frames")
	must(t, os.Mkdir(frames, 0700))
	must(t, os.WriteFile(filepath.Join(frames, "image"), []byte("inside"), 0600))
	must(t, os.WriteFile(filepath.Join(other, "image"), []byte("outside"), 0600))
	pinned, err := openRoot(frames)
	must(t, err)
	defer pinned.Close()
	must(t, os.Rename(frames, frames+"-old"))
	must(t, os.Symlink(other, frames))
	var out bytes.Buffer
	must(t, transfer(pinned, "image", nil, 0, &out))
	if out.String() != "inside" {
		t.Fatal("read through replacement")
	}
	for _, op := range []string{"read", "write"} {
		for _, args := range [][]string{{op, root, "frames/image"}, {op, frames, "image"}} {
			if op == "write" {
				args = append(args, "3")
			}
			if Run(args, strings.NewReader("new"), io.Discard) == nil {
				t.Fatal("accepted replaced parent", args)
			}
		}
	}
	must(t, Run([]string{"clean", root}, strings.NewReader("[]"), io.Discard))
	contents(t, filepath.Join(other, "image"), "outside")
}

type onRead func([]byte) (int, error)

func (f onRead) Read(b []byte) (int, error) { return f(b) }

func TestParentChangesDuringWrite(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows holds the directory against rename while open")
	}
	root, other := t.TempDir(), t.TempDir()
	frames := filepath.Join(root, "frames")
	must(t, os.WriteFile(filepath.Join(other, "image"), []byte("outside"), 0600))
	// The first read from the pipe happens after the temporary file was opened
	// but before rename. Both operations must use the very same directory.
	in := onRead(func(b []byte) (int, error) {
		must(t, os.Rename(frames, frames+"-old"))
		must(t, os.Symlink(other, frames))
		return copy(b, "inside"), io.EOF
	})
	must(t, Run([]string{"write", root, "frames/image", "6"}, in, io.Discard))
	contents(t, filepath.Join(frames+"-old", "image"), "inside")
	contents(t, filepath.Join(other, "image"), "outside")
}

func TestInterruptedWritePreservesPreviousExport(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "edit.otio")
	must(t, os.WriteFile(path, []byte("previous"), 0600))
	if Run([]string{"write", root, "edit.otio", "100"}, strings.NewReader("partial"), io.Discard) == nil {
		t.Fatal("accepted a truncated export")
	}
	contents(t, path, "previous")
	files, err := os.ReadDir(root)
	must(t, err)
	if len(files) != 1 {
		t.Fatal("temporary export remains")
	}
}
