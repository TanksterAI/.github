package nolint

import "os"

// Remove names the linter and the reason.
func Remove(path string) {
	os.Remove(path) //nolint:errcheck // best-effort cleanup of a temp file
}
