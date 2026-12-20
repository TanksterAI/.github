package govet

import "fmt"

// Label formats with the right verb.
func Label(name string) string {
	return fmt.Sprintf("%s!", name)
}
