mod inner {
    pub(crate) fn helper() -> u8 {
        1
    }
}

fn main() {
    let _ = inner::helper();
}
