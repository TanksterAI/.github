use tokio::time::sleep;

#[tokio::test(start_paused = true)]
async fn t() {
    tokio::time::sleep(d).await;
    sleep(d).await;
    assert!(true);
}
