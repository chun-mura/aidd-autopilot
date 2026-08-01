load test_helper

@test "test harness runs" {
  setup_mock_bin
  [ -d "$MOCK_BIN" ]
}
