package nolint

import "os"

// Remove silences errcheck without saying why.
func Remove(path string) {
	os.Remove(path) //nolint:errcheck
}
