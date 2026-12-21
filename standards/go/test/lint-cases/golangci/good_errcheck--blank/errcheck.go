package errcheck

import "os"

// Remove returns the error to the caller instead of discarding it.
func Remove(path string) error {
	return os.Remove(path)
}
