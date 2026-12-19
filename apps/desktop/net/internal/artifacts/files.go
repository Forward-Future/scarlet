// Package artifacts confines task file operations to open directory handles.
// Node has no portable openat/renameat. The desktop already ships this Go
// helper on every platform, and os.Root keeps each operation relative to a
// directory even when another process replaces its name.
package artifacts

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// Only the ancestors of the configured task artifact directory are trusted.
// Open its last component and each user-selected directory the same way.
// Root prevents escapes, and the identity check also rejects links within it.
func child(parent *os.Root, name string, create bool) (*os.Root, error) {
	if create {
		if err := parent.Mkdir(name, 0700); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, err
		}
	}
	info, err := parent.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, errors.New("artifact parent must be a directory")
	}
	dir, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	opened, err := dir.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		dir.Close()
		return nil, errors.New("artifact directory changed")
	}
	return dir, nil
}

func openRoot(path string) (*os.Root, error) {
	parent, err := os.OpenRoot(filepath.Dir(path))
	if err != nil {
		return nil, err
	}
	defer parent.Close()
	return child(parent, filepath.Base(path), false)
}

func transfer(root *os.Root, path string, in io.Reader, size int64, out io.Writer) error {
	write := in != nil
	if !filepath.IsLocal(path) || filepath.Clean(path) != path {
		return errors.New("invalid artifact path")
	}
	parts := strings.Split(path, string(filepath.Separator))
	for _, name := range parts {
		if strings.HasPrefix(name, ".") {
			return errors.New("invalid artifact path")
		}
	}
	dir := root
	for _, part := range parts[:len(parts)-1] {
		next, err := child(dir, part, write)
		if dir != root {
			dir.Close()
		}
		if err != nil {
			return err
		}
		dir = next
	}
	if dir != root {
		defer dir.Close()
	}
	name := parts[len(parts)-1]
	info, err := dir.Lstat(name)
	if err != nil && !(write && errors.Is(err, os.ErrNotExist)) {
		return err
	}
	if info != nil && !info.Mode().IsRegular() {
		return errors.New("artifact must be a regular file")
	}
	if write {
		return replace(dir, name, in, size)
	}
	file, err := dir.OpenFile(name, os.O_RDONLY|readFlags, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil {
		return err
	}
	if !opened.Mode().IsRegular() || !os.SameFile(info, opened) || !singleLink(file, opened) {
		return errors.New("artifact must be a private regular file")
	}
	_, err = io.Copy(out, file)
	return err
}

// Never truncate an existing entry. Creation, cleanup and replacement all
// address the same directory, even if the original path no longer names it.
func replace(dir *os.Root, name string, in io.Reader, size int64) error {
	temp := ".export-" + rand.Text()
	file, err := dir.OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	// EOF can also mean the caller stopped partway through sending an export.
	written, err := io.Copy(file, in)
	if err == nil && written != size {
		err = errors.New("incomplete artifact")
	}
	closeErr := file.Close()
	if err == nil {
		err = closeErr
	}
	if err == nil {
		err = dir.Rename(temp, name)
	}
	if err != nil {
		dir.Remove(temp)
	}
	return err
}

// Session cleanup uses the same handles. Never recurse through a replacement
// link while walking the ancestors of an export the editor is keeping.
func prune(dir *os.Root, keep []string) error {
	entries, err := fs.ReadDir(dir.FS(), ".")
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		info, err := dir.Lstat(name)
		if errors.Is(err, os.ErrNotExist) {
			continue // An export being written keeps a file here for a moment.
		}
		if err != nil {
			return err
		}
		preserve := false
		var nested []string
		for _, path := range keep {
			first, rest, inside := strings.Cut(path, string(filepath.Separator))
			// Most Mac and Windows disks open an entry under other spellings
			// of its name, so ask the disk which one the export is in.
			if named, err := dir.Lstat(first); err != nil || !os.SameFile(info, named) {
				continue
			}
			if !inside {
				preserve = true
				break
			}
			nested = append(nested, rest)
		}
		if preserve {
			continue
		}
		if len(nested) == 0 {
			if err := dir.RemoveAll(name); err != nil {
				return err
			}
			continue
		}
		sub, err := child(dir, name, false)
		if err != nil {
			return err
		}
		err = prune(sub, nested)
		sub.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

// Run is a one-operation pipe. File bytes go through stdin/stdout, never argv.
func Run(args []string, in io.Reader, out io.Writer) error {
	if len(args) > 0 && args[0] == "headless" {
		return runHeadless(args[1:], in, out)
	}
	if len(args) < 2 || !filepath.IsAbs(args[1]) {
		return errors.New("invalid artifact operation")
	}
	dir, err := openRoot(args[1])
	if err != nil {
		return err
	}
	defer dir.Close()
	switch {
	case args[0] == "read" && len(args) == 3:
		return transfer(dir, args[2], nil, 0, out)
	case args[0] == "write" && len(args) == 4:
		size, err := strconv.ParseInt(args[3], 10, 64)
		if err != nil || size < 0 {
			return errors.New("invalid artifact size")
		}
		return transfer(dir, args[2], in, size, out)
	case args[0] == "clean" && len(args) == 2:
		var keep []string
		if err := json.NewDecoder(in).Decode(&keep); err != nil {
			return err
		}
		return prune(dir, keep)
	default:
		return fmt.Errorf("unknown artifact operation %q", args[0])
	}
}
