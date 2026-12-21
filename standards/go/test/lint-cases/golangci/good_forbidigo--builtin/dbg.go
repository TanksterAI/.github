package dbg

import "strconv"

// Show returns the value as text for the caller to print.
func Show(a int) string {
	return strconv.Itoa(a)
}
