package nilerr

import "os"

// Check hides the error.
func Check(path string) error {
	_, err := os.Stat(path)
	if err != nil {
		return nil
	}
	return nil
}
