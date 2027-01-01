//go:build windows

package artifacts

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

var (
	modNtdll                     = syscall.NewLazyDLL("ntdll.dll")
	procNtCreateFile             = modNtdll.NewProc("NtCreateFile")
	procNtSetInformationFile     = modNtdll.NewProc("NtSetInformationFile")
	modKernel32                  = syscall.NewLazyDLL("kernel32.dll")
	procGetFinalPathNameByHandle = modKernel32.NewProc("GetFinalPathNameByHandleW")
)

const (
	fileReadData        = 0x00000001
	fileListDirectory   = 0x00000001
	fileWriteData       = 0x00000002
	fileAddFile         = 0x00000002
	fileReadAttributes  = 0x00000080
	fileWriteAttributes = 0x00000100
	rightDelete         = 0x00010000
	rightSynchronize    = 0x00100000

	shareReadWrite = syscall.FILE_SHARE_READ | syscall.FILE_SHARE_WRITE
	shareAll       = syscall.FILE_SHARE_READ | syscall.FILE_SHARE_WRITE | syscall.FILE_SHARE_DELETE

	fileFlagOpenReparsePoint = 0x00200000
	fileFlagBackupSemantics  = 0x02000000

	objCaseInsensitive = 0x00000040
	objDontReparse     = 0x00001000

	ntFileOpen   = 0x00000001
	ntFileCreate = 0x00000002

	fileSynchronousIONonalert = 0x00000020
	fileNonDirectoryFile      = 0x00000040
	fileOpenForBackupIntent   = 0x00004000
	fileOpenReparsePoint      = 0x00200000

	fileRenameInformation        = 10
	fileDispositionInformation   = 13
	fileDispositionInformationEx = 64

	fileDispositionDelete         = 0x00000001
	fileDispositionPosixSemantics = 0x00000002
	fileDispositionIgnoreReadonly = 0x00000010

	statusInvalidInfoClass        uint32 = 0xC0000003
	statusInvalidParameter        uint32 = 0xC000000D
	statusAccessDenied            uint32 = 0xC0000022
	statusObjectNameInvalid       uint32 = 0xC0000033
	statusObjectNameNotFound      uint32 = 0xC0000034
	statusObjectNameCollision     uint32 = 0xC0000035
	statusObjectPathNotFound      uint32 = 0xC000003A
	statusObjectPathSyntaxBad     uint32 = 0xC000003B
	statusSharingViolation        uint32 = 0xC0000043
	statusDeletePending           uint32 = 0xC0000056
	statusDiskFull                uint32 = 0xC000007F
	statusNotSupported            uint32 = 0xC00000BB
	statusReparsePointEncountered uint32 = 0xC000050B

	errHandleDiskFull syscall.Errno = 39
	errDiskFull       syscall.Errno = 112

	copyChunkBytes = 1 * 1024 * 1024
	copyFlushBytes = 64 * 1024 * 1024
)

type ioStatusBlock struct {
	Status      uint32
	Information uintptr
}

type ntUnicodeString struct {
	Length        uint16
	MaximumLength uint16
	Buffer        *uint16
}

type objectAttributes struct {
	Length             uint32
	RootDirectory      syscall.Handle
	ObjectName         *ntUnicodeString
	Attributes         uint32
	SecurityDescriptor uintptr
	SecurityQoS        uintptr
}

type fileRenameInfo struct {
	ReplaceIfExists byte
	RootDirectory   syscall.Handle
	FileNameLength  uint32
	FileName        [syscall.MAX_PATH]uint16
}

type fileDispositionInfo struct {
	DeleteFile byte
}

type fileDispositionInfoEx struct {
	Flags uint32
}

type headlessCmd struct {
	Op     string `json:"op"`
	Dest   string `json:"dest,omitempty"`
	Source string `json:"source,omitempty"`
}

type headlessReply struct {
	Ok    *bool  `json:"ok,omitempty"`
	Code  string `json:"code,omitempty"`
	Dev   string `json:"dev,omitempty"`
	Ino   string `json:"ino,omitempty"`
	Size  *int64 `json:"size,omitempty"`
	Space *int64 `json:"space,omitempty"`
}

type headlessErr struct {
	code string
}

func (e *headlessErr) Error() string { return e.code }

func writeReply(out io.Writer, r headlessReply) error {
	return json.NewEncoder(out).Encode(r)
}

func writeOK(out io.Writer, r headlessReply) error {
	ok := true
	r.Ok = &ok
	return writeReply(out, r)
}

func writeErr(out io.Writer, code string) error {
	ok := false
	_ = writeReply(out, headlessReply{Ok: &ok, Code: code})
	return nil
}

func fileIndex(info *syscall.ByHandleFileInformation) uint64 {
	return (uint64(info.FileIndexHigh) << 32) | uint64(info.FileIndexLow)
}

func fileSize(info *syscall.ByHandleFileInformation) int64 {
	return int64((uint64(info.FileSizeHigh) << 32) | uint64(info.FileSizeLow))
}

func toExtendedPath(p string) string {
	if strings.HasPrefix(p, `\\?\`) {
		return p
	}
	if strings.HasPrefix(p, `\\`) {
		return `\\?\UNC\` + p[2:]
	}
	return `\\?\` + p
}

func normalizeWinPath(p string) string {
	if strings.HasPrefix(p, `\\?\UNC\`) {
		p = `\\` + p[len(`\\?\UNC\`):]
	} else if len(p) >= 6 && strings.HasPrefix(p, `\\?\`) && p[5] == ':' {
		p = p[4:]
	}
	for len(p) > 3 && strings.HasSuffix(p, `\`) {
		p = p[:len(p)-1]
	}
	if len(p) == 2 && p[1] == ':' {
		p += `\`
	}
	return p
}

func sameWinPath(a, b string) bool {
	return strings.EqualFold(normalizeWinPath(a), normalizeWinPath(b))
}

func finalPathByHandle(h syscall.Handle) (string, error) {
	buf := make([]uint16, 260)
	for {
		r1, _, err := procGetFinalPathNameByHandle.Call(
			uintptr(h),
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(len(buf)),
			0, // VOLUME_NAME_DOS | FILE_NAME_NORMALIZED
		)
		n := int(r1)
		if n == 0 {
			return "", err
		}
		if n >= len(buf) {
			buf = make([]uint16, n+1)
			continue
		}
		return syscall.UTF16ToString(buf[:n]), nil
	}
}

func ntOpenChild(parent syscall.Handle, name string, access, share, disposition, options uint32, dontReparse bool) (syscall.Handle, uint32) {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `\/:`) {
		return syscall.InvalidHandle, statusObjectNameInvalid
	}
	u16, err := syscall.UTF16FromString(name)
	if err != nil {
		return syscall.InvalidHandle, statusObjectNameInvalid
	}
	byteLen := (len(u16) - 1) * 2
	if byteLen > 0xffff-2 {
		return syscall.InvalidHandle, statusObjectNameInvalid
	}
	us := ntUnicodeString{
		Length:        uint16(byteLen),
		MaximumLength: uint16(len(u16) * 2),
		Buffer:        &u16[0],
	}
	attrs := uint32(objCaseInsensitive)
	if dontReparse {
		attrs |= objDontReparse
	}
	oa := objectAttributes{
		RootDirectory: parent,
		ObjectName:    &us,
		Attributes:    attrs,
	}
	oa.Length = uint32(unsafe.Sizeof(oa))
	var h syscall.Handle
	var iosb ioStatusBlock
	r1, _, _ := procNtCreateFile.Call(
		uintptr(unsafe.Pointer(&h)),
		uintptr(access),
		uintptr(unsafe.Pointer(&oa)),
		uintptr(unsafe.Pointer(&iosb)),
		0,
		uintptr(syscall.FILE_ATTRIBUTE_NORMAL),
		uintptr(share),
		uintptr(disposition),
		uintptr(options),
		0,
		0,
	)
	runtime.KeepAlive(u16)
	runtime.KeepAlive(&us)
	runtime.KeepAlive(&oa)
	status := uint32(r1)
	// Older Windows 10 builds reject OBJ_DONT_REPARSE; callers already pass
	// FILE_OPEN_REPARSE_POINT on a single component and check ReparsePoint.
	if status == statusInvalidParameter && dontReparse {
		return ntOpenChild(parent, name, access, share, disposition, options, false)
	}
	if status != 0 {
		return syscall.InvalidHandle, status
	}
	return h, 0
}

func deleteHandle(h syscall.Handle) {
	var iosb ioStatusBlock
	ex := fileDispositionInfoEx{
		Flags: fileDispositionDelete | fileDispositionPosixSemantics | fileDispositionIgnoreReadonly,
	}
	r1, _, _ := procNtSetInformationFile.Call(
		uintptr(h),
		uintptr(unsafe.Pointer(&iosb)),
		uintptr(unsafe.Pointer(&ex)),
		uintptr(unsafe.Sizeof(ex)),
		uintptr(fileDispositionInformationEx),
	)
	runtime.KeepAlive(&ex)
	status := uint32(r1)
	if status == 0 {
		return
	}
	if status == statusInvalidInfoClass || status == statusInvalidParameter || status == statusNotSupported {
		info := fileDispositionInfo{DeleteFile: 1}
		_, _, _ = procNtSetInformationFile.Call(
			uintptr(h),
			uintptr(unsafe.Pointer(&iosb)),
			uintptr(unsafe.Pointer(&info)),
			uintptr(unsafe.Sizeof(info)),
			uintptr(fileDispositionInformation),
		)
		runtime.KeepAlive(&info)
	}
}

func renameNoReplace(hFile, hDir syscall.Handle, name string) uint32 {
	u16, err := syscall.UTF16FromString(name)
	if err != nil {
		return statusObjectNameInvalid
	}
	var info fileRenameInfo
	if len(u16) > len(info.FileName) {
		return statusObjectNameInvalid
	}
	info.ReplaceIfExists = 0
	info.RootDirectory = hDir
	info.FileNameLength = uint32((len(u16) - 1) * 2)
	copy(info.FileName[:], u16)
	var iosb ioStatusBlock
	r1, _, _ := procNtSetInformationFile.Call(
		uintptr(hFile),
		uintptr(unsafe.Pointer(&iosb)),
		uintptr(unsafe.Pointer(&info)),
		uintptr(unsafe.Sizeof(info)),
		uintptr(fileRenameInformation),
	)
	runtime.KeepAlive(&info)
	return uint32(r1)
}

func openRootDir(root string, writable, shareDelete bool) (syscall.Handle, syscall.ByHandleFileInformation, error) {
	var extra uint32
	if writable {
		extra = fileAddFile
	}
	return openRootDirWithAccess(root, extra, shareDelete)
}

func openRootDirWithAccess(root string, extra uint32, shareDelete bool) (syscall.Handle, syscall.ByHandleFileInformation, error) {
	var info syscall.ByHandleFileInformation
	if !filepath.IsAbs(root) {
		return syscall.InvalidHandle, info, &headlessErr{code: "invalid"}
	}
	p16, err := syscall.UTF16PtrFromString(toExtendedPath(root))
	if err != nil {
		return syscall.InvalidHandle, info, &headlessErr{code: "invalid"}
	}
	access := fileReadAttributes | fileListDirectory | rightSynchronize | extra
	share := uint32(shareReadWrite)
	if shareDelete {
		share = shareAll
	}
	h, err := syscall.CreateFile(
		p16,
		access,
		share,
		nil,
		syscall.OPEN_EXISTING,
		fileFlagBackupSemantics|fileFlagOpenReparsePoint,
		0,
	)
	if err != nil {
		switch {
		case errors.Is(err, syscall.ERROR_FILE_NOT_FOUND), errors.Is(err, syscall.ERROR_PATH_NOT_FOUND):
			return syscall.InvalidHandle, info, &headlessErr{code: "notfound"}
		case errors.Is(err, syscall.ERROR_ACCESS_DENIED):
			return syscall.InvalidHandle, info, &headlessErr{code: "denied"}
		default:
			return syscall.InvalidHandle, info, &headlessErr{code: "failed"}
		}
	}
	if err := syscall.GetFileInformationByHandle(h, &info); err != nil {
		syscall.CloseHandle(h)
		return syscall.InvalidHandle, info, &headlessErr{code: "failed"}
	}
	if info.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		syscall.CloseHandle(h)
		return syscall.InvalidHandle, info, &headlessErr{code: "reparse"}
	}
	if info.FileAttributes&syscall.FILE_ATTRIBUTE_DIRECTORY == 0 {
		syscall.CloseHandle(h)
		return syscall.InvalidHandle, info, &headlessErr{code: "invalid"}
	}
	final, err := finalPathByHandle(h)
	if err != nil || !sameWinPath(final, root) {
		syscall.CloseHandle(h)
		return syscall.InvalidHandle, info, &headlessErr{code: "reparse"}
	}
	return h, info, nil
}

func mapChildStatus(status uint32) error {
	switch status {
	case statusReparsePointEncountered:
		return &headlessErr{code: "reparse"}
	case statusObjectNameNotFound, statusObjectPathNotFound:
		return &headlessErr{code: "notfound"}
	case statusAccessDenied:
		return &headlessErr{code: "denied"}
	case statusObjectNameInvalid, statusObjectPathSyntaxBad:
		return &headlessErr{code: "invalid"}
	default:
		return &headlessErr{code: "failed"}
	}
}

func openImportHandle(root, relPath string, readData bool) (syscall.Handle, syscall.ByHandleFileInformation, error) {
	var info syscall.ByHandleFileInformation
	if relPath == "" || strings.ContainsRune(relPath, ':') || strings.ContainsRune(relPath, 0) {
		return syscall.InvalidHandle, info, &headlessErr{code: "invalid"}
	}
	parts := strings.FieldsFunc(relPath, func(r rune) bool { return r == '\\' || r == '/' })
	if len(parts) == 0 || strings.HasPrefix(relPath, `\`) || strings.HasPrefix(relPath, `/`) ||
		strings.HasSuffix(relPath, `\`) || strings.HasSuffix(relPath, `/`) {
		return syscall.InvalidHandle, info, &headlessErr{code: "invalid"}
	}
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return syscall.InvalidHandle, info, &headlessErr{code: "invalid"}
		}
	}
	// Reject doubled separators so relPath stays strictly canonical.
	if strings.Contains(relPath, `\\`) || strings.Contains(relPath, `//`) || strings.Contains(relPath, `\/`) || strings.Contains(relPath, `/\`) {
		return syscall.InvalidHandle, info, &headlessErr{code: "invalid"}
	}

	cur, _, err := openRootDir(root, false, true)
	if err != nil {
		return syscall.InvalidHandle, info, &headlessErr{code: "reparse"}
	}
	opts := uint32(fileOpenReparsePoint | fileOpenForBackupIntent | fileSynchronousIONonalert)
	for _, seg := range parts[:len(parts)-1] {
		next, status := ntOpenChild(cur, seg, fileReadAttributes|fileListDirectory|rightSynchronize, shareAll, ntFileOpen, opts, true)
		syscall.CloseHandle(cur)
		if status != 0 {
			return syscall.InvalidHandle, info, mapChildStatus(status)
		}
		var segInfo syscall.ByHandleFileInformation
		if err := syscall.GetFileInformationByHandle(next, &segInfo); err != nil {
			syscall.CloseHandle(next)
			return syscall.InvalidHandle, info, &headlessErr{code: "failed"}
		}
		if segInfo.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			syscall.CloseHandle(next)
			return syscall.InvalidHandle, info, &headlessErr{code: "reparse"}
		}
		if segInfo.FileAttributes&syscall.FILE_ATTRIBUTE_DIRECTORY == 0 {
			syscall.CloseHandle(next)
			return syscall.InvalidHandle, info, &headlessErr{code: "notfound"}
		}
		cur = next
	}

	access := uint32(fileReadAttributes | rightSynchronize)
	if readData {
		access |= fileReadData
	}
	leaf, status := ntOpenChild(cur, parts[len(parts)-1], access, shareAll, ntFileOpen, opts, true)
	syscall.CloseHandle(cur)
	if status != 0 {
		return syscall.InvalidHandle, info, mapChildStatus(status)
	}
	if err := syscall.GetFileInformationByHandle(leaf, &info); err != nil {
		ft, ftErr := syscall.GetFileType(leaf)
		syscall.CloseHandle(leaf)
		if ftErr == nil && ft != syscall.FILE_TYPE_DISK {
			return syscall.InvalidHandle, info, &headlessErr{code: "invalid"}
		}
		return syscall.InvalidHandle, info, &headlessErr{code: "failed"}
	}
	if info.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		syscall.CloseHandle(leaf)
		return syscall.InvalidHandle, info, &headlessErr{code: "reparse"}
	}
	ft, err := syscall.GetFileType(leaf)
	if err != nil || ft != syscall.FILE_TYPE_DISK {
		syscall.CloseHandle(leaf)
		return syscall.InvalidHandle, info, &headlessErr{code: "invalid"}
	}
	if info.FileAttributes&syscall.FILE_ATTRIBUTE_DIRECTORY != 0 {
		syscall.CloseHandle(leaf)
		return syscall.InvalidHandle, info, &headlessErr{code: "invalid"}
	}
	if info.NumberOfLinks != 1 {
		syscall.CloseHandle(leaf)
		return syscall.InvalidHandle, info, &headlessErr{code: "hardlink"}
	}
	expected := filepath.Join(append([]string{normalizeWinPath(root)}, parts...)...)
	final, err := finalPathByHandle(leaf)
	if err != nil || !sameWinPath(final, expected) {
		syscall.CloseHandle(leaf)
		return syscall.InvalidHandle, info, &headlessErr{code: "reparse"}
	}
	return leaf, info, nil
}

func startCommands(in io.Reader) (context.Context, <-chan headlessCmd) {
	ctx, cancel := context.WithCancel(context.Background())
	cmds := make(chan headlessCmd, 4)
	go func() {
		defer close(cmds)
		scanner := bufio.NewScanner(in)
		scanner.Buffer(make([]byte, 4096), 1024*1024)
		for scanner.Scan() {
			var cmd headlessCmd
			if err := json.Unmarshal(scanner.Bytes(), &cmd); err != nil {
				cancel()
				return
			}
			if cmd.Op == "abort" || cmd.Op == "close" {
				cancel()
				select {
				case cmds <- cmd:
				default:
				}
				return
			}
			select {
			case cmds <- cmd:
			case <-ctx.Done():
				return
			}
		}
		cancel()
	}()
	return ctx, cmds
}

// awaitFirstCommand starts reading commands from in and waits for the first one.
// It handles EOF, close, and abort directly and returns a nil command when done.
func awaitFirstCommand(in io.Reader, out io.Writer) (context.Context, <-chan headlessCmd, *headlessCmd, error) {
	ctx, cmds := startCommands(in)
	var cmd headlessCmd
	select {
	case c, ok := <-cmds:
		if !ok {
			return nil, nil, nil, nil
		}
		cmd = c
	case <-ctx.Done():
		select {
		case c := <-cmds:
			cmd = c
		default:
			return nil, nil, nil, nil
		}
	}
	if cmd.Op == "close" {
		return nil, nil, nil, writeOK(out, headlessReply{})
	}
	if cmd.Op == "abort" {
		return nil, nil, nil, writeErr(out, "aborted")
	}
	return ctx, cmds, &cmd, nil
}

func waitForSpace(ctx context.Context, cmds <-chan headlessCmd, out io.Writer, remaining int64) error {
	if ctx.Err() != nil {
		return &headlessErr{code: "aborted"}
	}
	if err := writeReply(out, headlessReply{Space: &remaining}); err != nil {
		return &headlessErr{code: "aborted"}
	}
	select {
	case <-ctx.Done():
		return &headlessErr{code: "aborted"}
	case cmd, ok := <-cmds:
		if !ok || cmd.Op != "go" {
			return &headlessErr{code: "aborted"}
		}
		return nil
	}
}

func isDiskFull(err error) bool {
	return errors.Is(err, errDiskFull) || errors.Is(err, errHandleDiskFull)
}

func steadyCopyHandles(ctx context.Context, cmds <-chan headlessCmd, out io.Writer, src, dst syscall.Handle, total int64) (int64, error) {
	remaining := total
	if err := waitForSpace(ctx, cmds, out, remaining); err != nil {
		return 0, err
	}
	buf := make([]byte, copyChunkBytes)
	var writtenTotal int64
	var unflushed int64
	for {
		if ctx.Err() != nil {
			return writtenTotal, &headlessErr{code: "aborted"}
		}
		n, err := syscall.Read(src, buf)
		if err != nil {
			return writtenTotal, &headlessErr{code: "failed"}
		}
		if n == 0 {
			break
		}
		offset := 0
		for offset < n {
			if ctx.Err() != nil {
				return writtenTotal, &headlessErr{code: "aborted"}
			}
			w, werr := syscall.Write(dst, buf[offset:n])
			if werr != nil {
				if isDiskFull(werr) {
					return writtenTotal, &headlessErr{code: "nospace"}
				}
				return writtenTotal, &headlessErr{code: "failed"}
			}
			if w <= 0 {
				return writtenTotal, &headlessErr{code: "failed"}
			}
			offset += w
		}
		writtenTotal += int64(n)
		unflushed += int64(n)
		if unflushed >= copyFlushBytes {
			if err := syscall.FlushFileBuffers(dst); err != nil {
				if isDiskFull(err) {
					return writtenTotal, &headlessErr{code: "nospace"}
				}
				return writtenTotal, &headlessErr{code: "failed"}
			}
			remaining -= unflushed
			if remaining < 0 {
				remaining = 0
			}
			unflushed = 0
			if err := waitForSpace(ctx, cmds, out, remaining); err != nil {
				return writtenTotal, err
			}
		}
	}
	if err := syscall.FlushFileBuffers(dst); err != nil {
		if isDiskFull(err) {
			return writtenTotal, &headlessErr{code: "nospace"}
		}
		return writtenTotal, &headlessErr{code: "failed"}
	}
	return writtenTotal, nil
}

func checkExportRoot(hDir syscall.Handle, root string, dev, ino uint64) error {
	final, err := finalPathByHandle(hDir)
	if err != nil || !sameWinPath(final, root) {
		return &headlessErr{code: "changed"}
	}
	cur, info, err := openRootDir(root, false, true)
	if err != nil {
		return &headlessErr{code: "changed"}
	}
	syscall.CloseHandle(cur)
	if uint64(info.VolumeSerialNumber) != dev || fileIndex(&info) != ino {
		return &headlessErr{code: "changed"}
	}
	return nil
}

func errCode(err error) string {
	var he *headlessErr
	if errors.As(err, &he) {
		return he.code
	}
	return "failed"
}

func isValidExportName(name string) bool {
	if name == "" || name == "." || name == ".." || len(name) > 255 {
		return false
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return !strings.ContainsAny(name, `\/:*?"<>|`)
}

func runHeadless(args []string, in io.Reader, out io.Writer) error {
	if len(args) < 1 {
		return writeErr(out, "invalid")
	}
	switch args[0] {
	case "verify-library":
		if len(args) != 2 {
			return writeErr(out, "invalid")
		}
		if err := verifyLibrary(args[1]); err != nil {
			return writeErr(out, errCode(err))
		}
		return writeOK(out, headlessReply{})
	case "inspect-dir":
		if len(args) < 2 || len(args) > 3 || (len(args) == 3 && args[2] != "writable") {
			return writeErr(out, "invalid")
		}
		h, info, err := openRootDir(args[1], len(args) == 3, true)
		if err != nil {
			return writeErr(out, errCode(err))
		}
		syscall.CloseHandle(h)
		return writeOK(out, headlessReply{
			Dev: strconv.FormatUint(uint64(info.VolumeSerialNumber), 10),
			Ino: strconv.FormatUint(fileIndex(&info), 10),
		})

	case "inspect-import":
		if len(args) != 3 {
			return writeErr(out, "invalid")
		}
		h, info, err := openImportHandle(args[1], args[2], false)
		if err != nil {
			return writeErr(out, errCode(err))
		}
		syscall.CloseHandle(h)
		size := fileSize(&info)
		return writeOK(out, headlessReply{
			Dev:  strconv.FormatUint(uint64(info.VolumeSerialNumber), 10),
			Ino:  strconv.FormatUint(fileIndex(&info), 10),
			Size: &size,
		})

	case "open-import":
		if len(args) != 5 {
			return writeErr(out, "invalid")
		}
		dev, err1 := strconv.ParseUint(args[3], 10, 64)
		ino, err2 := strconv.ParseUint(args[4], 10, 64)
		if err1 != nil || err2 != nil {
			return writeErr(out, "invalid")
		}
		hSrc, info, err := openImportHandle(args[1], args[2], true)
		if err != nil {
			return writeErr(out, "changed")
		}
		defer syscall.CloseHandle(hSrc)
		if uint64(info.VolumeSerialNumber) != dev || fileIndex(&info) != ino {
			return writeErr(out, "changed")
		}
		size := fileSize(&info)
		if err := writeOK(out, headlessReply{Size: &size}); err != nil {
			return nil
		}
		ctx, cmds, cmd, err := awaitFirstCommand(in, out)
		if cmd == nil {
			return err
		}
		if cmd.Op != "copy" || !filepath.IsAbs(cmd.Dest) {
			return writeErr(out, "invalid")
		}
		dst16, err := syscall.UTF16PtrFromString(toExtendedPath(cmd.Dest))
		if err != nil {
			return writeErr(out, "invalid")
		}
		hDst, err := syscall.CreateFile(
			dst16,
			fileWriteData|fileReadAttributes|fileWriteAttributes|rightDelete|rightSynchronize,
			syscall.FILE_SHARE_READ,
			nil,
			syscall.CREATE_NEW,
			syscall.FILE_ATTRIBUTE_NORMAL|fileFlagOpenReparsePoint,
			0,
		)
		if err != nil {
			if isDiskFull(err) {
				return writeErr(out, "nospace")
			}
			if errors.Is(err, syscall.ERROR_FILE_EXISTS) || errors.Is(err, syscall.ERROR_ALREADY_EXISTS) {
				return writeErr(out, "exists")
			}
			return writeErr(out, "failed")
		}
		kept := false
		dstClosed := false
		closeDst := func() error {
			if dstClosed {
				return nil
			}
			dstClosed = true
			if !kept {
				deleteHandle(hDst)
			}
			return syscall.CloseHandle(hDst)
		}
		defer func() { _ = closeDst() }()

		written, err := steadyCopyHandles(ctx, cmds, out, hSrc, hDst, size)
		if err != nil {
			return writeErr(out, errCode(err))
		}
		var afterSrc syscall.ByHandleFileInformation
		if err := syscall.GetFileInformationByHandle(hSrc, &afterSrc); err != nil ||
			uint64(afterSrc.VolumeSerialNumber) != dev || fileIndex(&afterSrc) != ino ||
			fileSize(&afterSrc) != size || written != size || afterSrc.NumberOfLinks != 1 {
			return writeErr(out, "changed")
		}
		if err := syscall.SetFileTime(hDst, nil, &info.LastAccessTime, &info.LastWriteTime); err != nil {
			return writeErr(out, "failed")
		}
		kept = true
		if err := closeDst(); err != nil {
			return writeErr(out, "failed")
		}
		return writeOK(out, headlessReply{})

	case "open-export":
		if len(args) != 5 {
			return writeErr(out, "invalid")
		}
		root, requested := args[1], args[4]
		dev, err1 := strconv.ParseUint(args[2], 10, 64)
		ino, err2 := strconv.ParseUint(args[3], 10, 64)
		if err1 != nil || err2 != nil || !isValidExportName(requested) {
			return writeErr(out, "invalid")
		}
		// Omit FILE_SHARE_DELETE so Windows refuses renaming or deleting the approved
		// directory while this export is prepared and published.
		hDir, dirInfo, err := openRootDir(root, true, false)
		if err != nil {
			return writeErr(out, "changed")
		}
		defer syscall.CloseHandle(hDir)
		if uint64(dirInfo.VolumeSerialNumber) != dev || fileIndex(&dirInfo) != ino {
			return writeErr(out, "changed")
		}
		if err := checkExportRoot(hDir, root, dev, ino); err != nil {
			return writeErr(out, "changed")
		}
		probeOpts := uint32(fileOpenReparsePoint | fileOpenForBackupIntent | fileSynchronousIONonalert)
		existing, status := ntOpenChild(hDir, requested, fileReadAttributes|rightSynchronize, shareAll, ntFileOpen, probeOpts, false)
		switch status {
		case 0:
			syscall.CloseHandle(existing)
			return writeErr(out, "exists")
		case statusReparsePointEncountered, statusSharingViolation, statusDeletePending, statusObjectNameCollision:
			return writeErr(out, "exists")
		case statusObjectNameNotFound:
		case statusObjectNameInvalid, statusObjectPathSyntaxBad:
			return writeErr(out, "invalid")
		default:
			return writeErr(out, "failed")
		}
		if err := writeOK(out, headlessReply{}); err != nil {
			return nil
		}
		ctx, cmds, cmd, err := awaitFirstCommand(in, out)
		if cmd == nil {
			return err
		}
		if cmd.Op != "publish" || !filepath.IsAbs(cmd.Source) {
			return writeErr(out, "invalid")
		}
		if err := checkExportRoot(hDir, root, dev, ino); err != nil {
			return writeErr(out, "changed")
		}
		src16, err := syscall.UTF16PtrFromString(toExtendedPath(cmd.Source))
		if err != nil {
			return writeErr(out, "failed")
		}
		hSrc, err := syscall.CreateFile(
			src16,
			fileReadData|fileReadAttributes|rightSynchronize,
			shareAll,
			nil,
			syscall.OPEN_EXISTING,
			fileFlagOpenReparsePoint,
			0,
		)
		if err != nil {
			return writeErr(out, "failed")
		}
		defer syscall.CloseHandle(hSrc)
		if ft, err := syscall.GetFileType(hSrc); err != nil || ft != syscall.FILE_TYPE_DISK {
			return writeErr(out, "failed")
		}
		var srcInfo syscall.ByHandleFileInformation
		if err := syscall.GetFileInformationByHandle(hSrc, &srcInfo); err != nil ||
			srcInfo.FileAttributes&(syscall.FILE_ATTRIBUTE_DIRECTORY|syscall.FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
			return writeErr(out, "failed")
		}
		srcSize := fileSize(&srcInfo)
		if srcSize <= 0 {
			return writeErr(out, "failed")
		}
		partial := "." + rand.Text() + ".partial"
		createOpts := uint32(fileNonDirectoryFile | fileOpenReparsePoint | fileOpenForBackupIntent | fileSynchronousIONonalert)
		hPartial, status := ntOpenChild(
			hDir,
			partial,
			fileWriteData|fileReadAttributes|fileWriteAttributes|rightDelete|rightSynchronize,
			syscall.FILE_SHARE_READ,
			ntFileCreate,
			createOpts,
			false,
		)
		if status != 0 {
			if status == statusDiskFull {
				return writeErr(out, "nospace")
			}
			return writeErr(out, "failed")
		}
		published := false
		partialClosed := false
		closePartial := func() error {
			if partialClosed {
				return nil
			}
			partialClosed = true
			if !published {
				deleteHandle(hPartial)
			}
			return syscall.CloseHandle(hPartial)
		}
		defer func() { _ = closePartial() }()

		written, err := steadyCopyHandles(ctx, cmds, out, hSrc, hPartial, srcSize)
		if err != nil {
			return writeErr(out, errCode(err))
		}
		var savedInfo syscall.ByHandleFileInformation
		if err := syscall.GetFileInformationByHandle(hPartial, &savedInfo); err != nil ||
			written != srcSize || fileSize(&savedInfo) != srcSize || savedInfo.NumberOfLinks != 1 ||
			savedInfo.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
			savedInfo.VolumeSerialNumber != dirInfo.VolumeSerialNumber {
			return writeErr(out, "failed")
		}
		if err := checkExportRoot(hDir, root, dev, ino); err != nil {
			return writeErr(out, "changed")
		}
		if ctx.Err() != nil {
			return writeErr(out, "aborted")
		}
		// Claim the final name relative to the open directory handle with ReplaceIfExists=0.
		// This works without hard links and never follows or replaces an existing entry.
		delays := []time.Duration{50 * time.Millisecond, 150 * time.Millisecond, 350 * time.Millisecond}
		for attempt := 0; ; attempt++ {
			status = renameNoReplace(hPartial, hDir, requested)
			if status != statusSharingViolation || attempt >= len(delays) || ctx.Err() != nil {
				break
			}
			select {
			case <-time.After(delays[attempt]):
			case <-ctx.Done():
				return writeErr(out, "aborted")
			}
		}
		switch status {
		case 0:
			published = true
			if err := closePartial(); err != nil {
				return writeErr(out, "failed")
			}
			return writeOK(out, headlessReply{})
		case statusObjectNameCollision, statusDeletePending:
			return writeErr(out, "exists")
		case statusDiskFull:
			return writeErr(out, "nospace")
		case statusObjectNameInvalid, statusObjectPathSyntaxBad:
			return writeErr(out, "invalid")
		default:
			return writeErr(out, "failed")
		}

	default:
		return writeErr(out, "invalid")
	}
}
