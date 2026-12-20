package dbg

import (
	"fmt"
	"io"
)

// Show writes to the writer it is given.
func Show(w io.Writer, a int) error {
	_, err := fmt.Fprintln(w, a)
	return err
}
