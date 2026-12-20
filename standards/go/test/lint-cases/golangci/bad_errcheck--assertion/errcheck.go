package errcheck

// Name asserts without checking.
func Name(v any) string {
	return v.(string)
}
