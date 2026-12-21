package receiver

// Box holds nothing.
type Box struct{}

// Name never reads its receiver.
func (b Box) Name() string {
	return "box"
}
