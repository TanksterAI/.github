package nilerr

import "os"

// Check returns the error from stat, so the caller can act on it.
func Check(path string) error {
	_, err := os.Stat(path)
	if err != nil {
		return err
	}
	return nil
}
