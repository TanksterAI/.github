package errorlint

import (
	"errors"
	"io"
)

// AtEnd unwraps with errors.Is.
func AtEnd(err error) bool {
	return errors.Is(err, io.EOF)
}
