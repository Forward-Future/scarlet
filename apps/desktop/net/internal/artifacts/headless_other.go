//go:build !windows

package artifacts

import (
	"errors"
	"io"
)

func runHeadless([]string, io.Reader, io.Writer) error {
	return errors.New("headless file helper is only used on Windows")
}
