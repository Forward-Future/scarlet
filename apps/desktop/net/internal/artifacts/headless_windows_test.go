//go:build windows

package artifacts

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
)

func runInspectDir(t *testing.T, args ...string) headlessReply {
	t.Helper()
	var out bytes.Buffer
	must(t, Run(append([]string{"headless"}, args...), nil, &out))
	var r headlessReply
	must(t, json.Unmarshal(bytes.TrimSpace(out.Bytes()), &r))
	return r
}

type headlessSession struct {
	pw     *io.PipeWriter
	dec    *json.Decoder
	done   chan error
	closed bool
}

func startHeadlessSession(t *testing.T, args ...string) *headlessSession {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan error, 1)
	go func() {
		err := Run(append([]string{"headless"}, args...), inR, outW)
		_ = outW.Close()
		done <- err
	}()
	return &headlessSession{pw: inW, dec: json.NewDecoder(outR), done: done}
}

func (s *headlessSession) read(t *testing.T) headlessReply {
	t.Helper()
	var r headlessReply
	must(t, s.dec.Decode(&r))
	return r
}

func (s *headlessSession) send(t *testing.T, cmd headlessCmd) {
	t.Helper()
	must(t, json.NewEncoder(s.pw).Encode(cmd))
}

func (s *headlessSession) close() {
	if s.closed {
		return
	}
	s.closed = true
	_ = s.pw.Close()
	<-s.done
}

func realTempDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	return dir
}

func TestHeadlessWindowsImportAndExport(t *testing.T) {
	base := realTempDir(t)
	inbox := filepath.Join(base, "inbox")
	sub := filepath.Join(inbox, "گفتگو")
	exports := filepath.Join(base, "exports")
	outside := filepath.Join(base, "outside")
	for _, d := range []string{inbox, sub, exports, outside} {
		must(t, os.MkdirAll(d, 0700))
	}

	clip := filepath.Join(sub, "take.mp4")
	outsideFile := filepath.Join(outside, "secret.mp4")
	must(t, os.WriteFile(clip, []byte("original-clip"), 0600))
	must(t, os.WriteFile(outsideFile, []byte("secret-clip"), 0600))

	// Inspect valid directory and import file.
	dirInfo := runInspectDir(t, "inspect-dir", exports, "writable")
	if dirInfo.Ok == nil || !*dirInfo.Ok || dirInfo.Dev == "" || dirInfo.Ino == "" {
		t.Fatalf("expected ok inspect-dir, got %+v", dirInfo)
	}
	inspected := runInspectDir(t, "inspect-import", inbox, filepath.Join("گفتگو", "take.mp4"))
	if inspected.Ok == nil || !*inspected.Ok || inspected.Size == nil || *inspected.Size != int64(len("original-clip")) {
		t.Fatalf("expected ok inspect-import, got %+v", inspected)
	}

	// Refuse hard links.
	hard := filepath.Join(inbox, "hard.mp4")
	must(t, os.Link(outsideFile, hard))
	if r := runInspectDir(t, "inspect-import", inbox, "hard.mp4"); r.Code != "hardlink" {
		t.Fatalf("expected hardlink, got %+v", r)
	}

	// Refuse file symlink if permitted on this machine (always permitted on elevated CI runners).
	sym := filepath.Join(inbox, "sym.mp4")
	if err := os.Symlink(outsideFile, sym); err == nil {
		if r := runInspectDir(t, "inspect-import", inbox, "sym.mp4"); r.Code != "reparse" {
			t.Fatalf("expected reparse for symlink, got %+v", r)
		}
	}

	// Refuse directory symlink if permitted.
	dirSym := filepath.Join(inbox, "dir-sym")
	if err := os.Symlink(outside, dirSym); err == nil {
		if r := runInspectDir(t, "inspect-import", inbox, filepath.Join("dir-sym", "secret.mp4")); r.Code != "reparse" {
			t.Fatalf("expected reparse for dir symlink, got %+v", r)
		}
	}

	// Open import file by handle, then verify wrong identity is rejected.
	wrongIno := "0"
	if v, err := strconv.ParseUint(inspected.Ino, 10, 64); err == nil {
		wrongIno = strconv.FormatUint(v^1, 10)
	}
	bad := startHeadlessSession(t, "open-import", inbox, filepath.Join("گفتگو", "take.mp4"), inspected.Dev, wrongIno)
	defer bad.close()
	if r := bad.read(t); r.Code != "changed" {
		t.Fatalf("expected changed for mismatched identity, got %+v", r)
	}
	bad.close()

	// Open import file by handle, delete/replace the path while held open, and confirm copy reads the original handle.
	sess := startHeadlessSession(t, "open-import", inbox, filepath.Join("گفتگو", "take.mp4"), inspected.Dev, inspected.Ino)
	defer sess.close()
	if r := sess.read(t); r.Ok == nil || !*r.Ok {
		t.Fatalf("expected ok open-import, got %+v", r)
	}
	moved := filepath.Join(base, "moved-take.mp4")
	must(t, os.Rename(clip, moved))
	must(t, os.WriteFile(clip, []byte("swapped-clip!"), 0600))
	dest := filepath.Join(base, "copied.mp4")
	sess.send(t, headlessCmd{Op: "copy", Dest: dest})
	if r := sess.read(t); r.Space == nil || *r.Space != int64(len("original-clip")) {
		t.Fatalf("expected space check, got %+v", r)
	}
	sess.send(t, headlessCmd{Op: "go"})
	if r := sess.read(t); r.Ok == nil || !*r.Ok {
		t.Fatalf("expected ok copy from open handle, got %+v", r)
	}
	sess.close()
	contents(t, dest, "original-clip")

	// Export: hold directory against rename, reject collisions, support concurrent race, and clean up on abort.
	render := filepath.Join(base, "render.mp4")
	must(t, os.WriteFile(render, []byte("rendered-video"), 0600))
	exp := startHeadlessSession(t, "open-export", exports, dirInfo.Dev, dirInfo.Ino, "Movie.mp4")
	defer exp.close()
	if r := exp.read(t); r.Ok == nil || !*r.Ok {
		t.Fatalf("expected ok open-export, got %+v", r)
	}
	if err := os.Rename(exports, filepath.Join(base, "exports-moved")); err == nil {
		t.Fatal("expected prepared export directory to resist rename on Windows")
	}
	// Abort before disk space approval must remove the .partial file.
	exp.send(t, headlessCmd{Op: "publish", Source: render})
	if r := exp.read(t); r.Space == nil {
		t.Fatalf("expected space request, got %+v", r)
	}
	exp.send(t, headlessCmd{Op: "abort"})
	if r := exp.read(t); r.Code != "aborted" {
		t.Fatalf("expected aborted, got %+v", r)
	}
	exp.close()
	if entries, err := os.ReadDir(exports); err != nil || len(entries) != 0 {
		t.Fatalf("expected empty exports dir after abort, got %v %v", entries, err)
	}

	// Concurrent publish to the same filename (including case-insensitive variant): exactly one wins.
	render2 := filepath.Join(base, "render2.mp4")
	must(t, os.WriteFile(render2, []byte("second-render!"), 0600))
	a := startHeadlessSession(t, "open-export", exports, dirInfo.Dev, dirInfo.Ino, "Film.mp4")
	b := startHeadlessSession(t, "open-export", exports, dirInfo.Dev, dirInfo.Ino, "film.MP4")
	defer a.close()
	defer b.close()
	if r := a.read(t); r.Ok == nil || !*r.Ok {
		t.Fatalf("a open failed: %+v", r)
	}
	if r := b.read(t); r.Ok == nil || !*r.Ok {
		t.Fatalf("b open failed: %+v", r)
	}
	var wg sync.WaitGroup
	results := make([]headlessReply, 2)
	for i, pair := range []struct {
		s   *headlessSession
		src string
	}{{a, render}, {b, render2}} {
		wg.Add(1)
		go func(idx int, s *headlessSession, src string) {
			defer wg.Done()
			s.send(t, headlessCmd{Op: "publish", Source: src})
			_ = s.read(t)
			s.send(t, headlessCmd{Op: "go"})
			results[idx] = s.read(t)
			s.close()
		}(i, pair.s, pair.src)
	}
	wg.Wait()
	wins, existsCount := 0, 0
	for _, r := range results {
		if r.Ok != nil && *r.Ok {
			wins++
		} else if r.Code == "exists" {
			existsCount++
		}
	}
	if wins != 1 || existsCount != 1 {
		t.Fatalf("expected 1 win and 1 exists, got %+v", results)
	}
	if entries, err := os.ReadDir(exports); err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 file in exports, got %v %v", entries, err)
	}

	// Replacing the export directory after close is rejected by open-export.
	movedExports := filepath.Join(base, "exports-old")
	must(t, os.Rename(exports, movedExports))
	must(t, os.Mkdir(exports, 0700))
	replaced := startHeadlessSession(t, "open-export", exports, dirInfo.Dev, dirInfo.Ino, "Next.mp4")
	defer replaced.close()
	if r := replaced.read(t); r.Code != "changed" {
		t.Fatalf("expected changed after directory replacement, got %+v", r)
	}
	replaced.close()
}
