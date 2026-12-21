package errcheck

import "os"

// Remove drops the error.
func Remove(path string) {
	os.Remove(path)
}
