package govet

import "fmt"

// Label formats with the wrong verb.
func Label(name string) string {
	return fmt.Sprintf("%d", name)
}
