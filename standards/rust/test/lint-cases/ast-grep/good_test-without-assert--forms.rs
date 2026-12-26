#[test]
fn method() {
    expect![[""]].assert_eq(&actual);
}

#[test]
fn snapshot() {
    insta::assert_json_snapshot!(value);
}

#[test]
fn branch() {
    if ready() {
        prop_assert_eq!(1, 1);
    }
}

#[test_case(1 => 2)]
fn table(x: u8) -> u8 {
    x + 1
}

#[::test_case::test_case(1 => 2)]
fn absolute_path_table(x: u8) -> u8 {
    x + 1
}
