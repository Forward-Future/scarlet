// The standalone MCP build needs just the file operations, without Tailscale.
package main

import (
	"fmt"
	"os"

	"scarlet/net/internal/artifacts"
)

func main() {
	if err := artifacts.Run(os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
