package nolint

import "os"

// Remove silences errcheck and says why.
func Remove(path string) {
	os.Remove(path) //nolint:errcheck // the caller only wants the attempt
}
