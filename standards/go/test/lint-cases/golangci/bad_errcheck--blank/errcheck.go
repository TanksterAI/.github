package errcheck

import "os"

// Remove assigns the error to the blank identifier.
func Remove(path string) {
	_ = os.Remove(path)
}
