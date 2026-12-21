package errcheck

// Name checks the assertion and returns whether it held.
func Name(v any) (string, bool) {
	s, ok := v.(string)
	return s, ok
}
