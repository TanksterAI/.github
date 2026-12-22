mod inner {
    pub fn helper() -> u8 {
        1
    }
}

fn main() {
    let _ = inner::helper();
}
