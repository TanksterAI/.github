package errcheck

import (
	"fmt"
	"os"
)

// Remove returns the error with context.
func Remove(path string) error {
	if err := os.Remove(path); err != nil {
		return fmt.Errorf("remove %s: %w", path, err)
	}
	return nil
}

// Name checks the assertion.
func Name(v any) (string, bool) {
	s, ok := v.(string)
	return s, ok
}
