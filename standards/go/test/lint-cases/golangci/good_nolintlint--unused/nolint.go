package nolint

import "os"

// Attempt silences the one unchecked error it has, with its reason.
func Attempt(path string) {
	os.Remove(path) //nolint:errcheck // a missing file is fine here
}
