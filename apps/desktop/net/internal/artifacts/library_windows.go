//go:build windows

package artifacts

import (
	"os"
	"path/filepath"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Windows PowerShell's .NET Framework can reject an otherwise private library
// when a preview name exceeds MAX_PATH. Verify an existing library by handle,
// one component at a time. This operation never changes owners or permissions.
func verifyLibrary(root string) error {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	// A profile or TEMP path may use an 8.3 alias. Expand only the spelling,
	// without resolving junctions. The opened handle must still match this path.
	if !filepath.IsAbs(root) {
		return &headlessErr{code: "invalid"}
	}
	path, err := windows.UTF16PtrFromString(toExtendedPath(root))
	if err != nil {
		return err
	}
	long := make([]uint16, 32768)
	n, err := windows.GetLongPathName(path, &long[0], uint32(len(long)))
	if err != nil || n == 0 || n >= uint32(len(long)) {
		return &headlessErr{code: "invalid"}
	}
	h, _, err := openRootDirWithAccess(windows.UTF16ToString(long[:n]), windows.READ_CONTROL, false)
	if err != nil {
		return err
	}
	scan := libraryScan{user: user.User.Sid, links: make(map[uint64]uint32)}
	if err := scan.check(h, ""); err != nil {
		return err
	}
	// A preview and its cached section can share a file. No name may be outside the tree.
	for _, remaining := range scan.links {
		if remaining != 0 {
			return &headlessErr{code: "hardlink"}
		}
	}
	return nil
}

type libraryScan struct {
	user  *windows.SID
	links map[uint64]uint32
}

// check owns h. Keep the parent pinned while inspecting all its children.
func (s *libraryScan) check(h syscall.Handle, name string) error {
	file := os.NewFile(uintptr(h), "library")
	defer file.Close()
	var info syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(h, &info); err != nil {
		return err
	}
	if info.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return &headlessErr{code: "reparse"}
	}
	dir := info.FileAttributes&syscall.FILE_ATTRIBUTE_DIRECTORY != 0
	sd, err := windows.GetSecurityInfo(windows.Handle(h), windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || !ownerOnly(sd, s.user, name == "", dir) {
		return &headlessErr{code: "denied"}
	}
	// The handle-relative open is case-insensitive. Never count the same entry twice
	// in a directory configured for case-sensitive names.
	if name != "" && (dir || info.NumberOfLinks != 1) {
		final, err := finalPathByHandle(h)
		if err != nil || filepath.Base(final) != name {
			return &headlessErr{code: "changed"}
		}
	}
	if !dir {
		if info.NumberOfLinks != 1 {
			key := fileIndex(&info)
			left, found := s.links[key]
			if !found {
				left = info.NumberOfLinks
			}
			if left == 0 || key == 0 {
				return &headlessErr{code: "hardlink"}
			}
			s.links[key] = left - 1
		}
		return nil
	}
	names, err := file.Readdirnames(-1)
	if err != nil {
		return err
	}
	for _, name := range names {
		child, status := ntOpenChild(h, name, windows.READ_CONTROL|fileReadAttributes|fileListDirectory|rightSynchronize,
			shareReadWrite, ntFileOpen, fileOpenReparsePoint|fileSynchronousIONonalert, true)
		if status != 0 {
			return mapChildStatus(status)
		}
		if err := s.check(child, name); err != nil {
			return err
		}
	}
	return nil
}

// Require the same protected, inheritable owner-only root as the initial setup.
// For children accept only the single full-control grant, explicit or inherited.
func ownerOnly(sd *windows.SECURITY_DESCRIPTOR, user *windows.SID, root, dir bool) bool {
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !owner.Equals(user) {
		return false
	}
	flags, _, err := sd.Control()
	if err != nil || (root && flags&windows.SE_DACL_PROTECTED == 0) {
		return false
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil || acl.AceCount != 1 {
		return false
	}
	var ace *windows.ACCESS_ALLOWED_ACE
	const fullControl = 0x1f01ff
	if windows.GetAce(acl, 0, &ace) != nil || ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE || ace.Mask != fullControl {
		return false
	}
	inherit := ace.Header.AceFlags
	if !root {
		inherit &^= windows.INHERITED_ACE
	}
	if dir {
		if inherit != windows.OBJECT_INHERIT_ACE|windows.CONTAINER_INHERIT_ACE {
			return false
		}
	} else if inherit != 0 {
		return false
	}
	return (*windows.SID)(unsafe.Pointer(&ace.SidStart)).Equals(user)
}
