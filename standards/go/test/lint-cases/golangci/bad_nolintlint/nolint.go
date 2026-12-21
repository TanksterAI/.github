package nolint

import "os"

// Remove silences every linter.
func Remove(path string) {
	os.Remove(path) //nolint
}
