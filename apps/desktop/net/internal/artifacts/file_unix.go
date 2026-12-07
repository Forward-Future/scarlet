//go:build unix

package artifacts

import (
	"os"
	"syscall"
)

// A concurrent replacement with a pipe must not block the file check.
const readFlags = syscall.O_NONBLOCK | syscall.O_NOFOLLOW

func singleLink(_ *os.File, info os.FileInfo) bool {
	return info.Sys().(*syscall.Stat_t).Nlink == 1
}
