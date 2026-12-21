package errorlint

import "io"

// AtEnd compares an error with ==.
func AtEnd(err error) bool {
	return err == io.EOF
}
