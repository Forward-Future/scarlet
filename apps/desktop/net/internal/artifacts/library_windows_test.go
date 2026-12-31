//go:build windows

package artifacts

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestVerifyPrivateLibrary(t *testing.T) {
	base := realTempDir(t)
	root := filepath.Join(base, "private test library")
	must(t, os.Mkdir(root, 0700))
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	must(t, err)
	set := func(path, rules string) {
		t.Helper()
		sd, err := windows.SecurityDescriptorFromString("D:P" + rules)
		must(t, err)
		dacl, _, err := sd.DACL()
		must(t, err)
		must(t, windows.SetNamedSecurityInfo(toExtendedPath(path), windows.SE_FILE_OBJECT,
			windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
			user.User.Sid, nil, dacl, nil))
	}
	check := func(want bool) {
		t.Helper()
		reply := runInspectDir(t, "verify-library", root)
		if reply.Ok == nil || *reply.Ok != want {
			t.Fatalf("expected private=%v, got %+v", want, reply)
		}
	}
	dirRule := "(A;OICI;FA;;;" + user.User.Sid.String() + ")"
	fileRule := "(A;;FA;;;" + user.User.Sid.String() + ")"
	set(root, dirRule+"(A;OICI;FR;;;WD)")
	check(false)
	set(root, dirRule)
	check(true)
	// A volume with short names disabled returns the original spelling.
	full, err := windows.UTF16PtrFromString(root)
	must(t, err)
	short := make([]uint16, 32768)
	n, err := windows.GetShortPathName(full, &short[0], uint32(len(short)))
	must(t, err)
	alias := windows.UTF16ToString(short[:n])
	must(t, verifyLibrary(alias))
	long := filepath.Join(root, strings.Repeat("a", 130))
	must(t, os.Mkdir(long, 0700))
	set(long, dirRule)
	clip := filepath.Join(long, strings.Repeat("b", 140)+".mp4")
	must(t, os.WriteFile(clip, []byte("clip"), 0600))
	set(clip, fileRule)
	check(true)
	set(clip, fileRule+"(A;;FR;;;WD)")
	check(false)
	set(clip, fileRule)
	preview := filepath.Join(root, "preview.mp4")
	must(t, os.Link(clip, preview))
	check(true)
	outside := filepath.Join(base, "outside.mp4")
	must(t, os.Link(clip, outside))
	check(false)
	if verifyLibrary(alias) == nil {
		t.Fatal("short path accepted an outside link")
	}
	must(t, os.Remove(outside))
	if err := os.Symlink(base, filepath.Join(root, "junction")); err == nil {
		check(false)
	}
}
