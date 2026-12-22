#[tokio::test]
#[doc = "start_paused = true"]
async fn waits() {
    tokio::time::sleep(Duration::from_secs(1)).await;
}
