export const LOCAL_AA_GOLDEN_KEY = Uint8Array.from({ length: 32 }, (_, index) => index)

export const LOCAL_AA_BASE_GOLDEN_VECTORS = Object.freeze({
  unicode_attempt_candidate_position_1_case_사례_1_verifier:
    "9e3e7cf8595e268d3ec6714ecb2ef60f31a5e5be380b3700671534f643c53558",
  stdin_한글_newline_A_utf8_bytes: 8,
  stdin_한글_newline_A_key_00_to_1f:
    "sha256:0f25cabc8d9db694d3e25fd9941f9abcea617cad2c72db16f6910e7cd3e7e32c",
  conformance_request_digest:
    "sha256:650eac69a05d29df6db37011828eecec2087653285179cdcbdfa317528bf9a9d",
  conformance_public_identity_digest:
    "sha256:ec9dd68ed45124a2d722a7d4dea17301b2abaa7fe7c16e3e4822db1dffc3d917",
})

/** Independently generated once from the normative LP/CJ/HMAC registry inputs. */
export const LOCAL_AA_COMPLETE_GOLDEN_VECTORS = Object.freeze({
  authoring_digest: "sha256:fe8ccd7a73971a310ca22fa1338f218de5be00385135a1a6adb538f15640cbbf",
  plan_content: "sha256:765dbd4e6a9d8adbd3a8150982873cbc75517e7bd286001babad86bbabef22df",
  plan_auth: "sha256:e0ab21a2ac3be7b9c88bbc0f1ee0cfa2ebc499fa92ff14a405f96970409d3912",
  workspace: "c3bdbebb4de047d3332a74e0d51e1158095b92298c8da4894e6495626b29aa4f",
  run_id: "sha256:89b14a46cd17e157ed961ef90bb072b1d8249b220d1091d21cc7f8d6724636e5",
  enrollment_content: "sha256:d21c9e24ac95b431566daaee17b0c4acbd9ffd8c46a31724559de3bf3c71a1eb",
  enrollment_auth: "sha256:8ba13422d28afbfe39bab9f683962b200f0492d6ac0b68b27fbcc4b670e891bf",
  request_digest: "sha256:cfaf1b05b33dccfc22f773afd5db27681bba578141655428f7d61bc03d162029",
  request_public_identity:
    "sha256:fb3f1840968822eee78122e95ef5a5f362b48d196b77fff15fac8f4f104df0dd",
  request_argv: "sha256:ee1f897bab98bb7585c2908fdab45863d4495b622829b9607eb57006516ce0be",
  request_environment: "sha256:0b7b7aa87ce7546dabdd2d4e39e0288e49a8f8753f8239092eeee1129d6c79de",
  expected_identity: "sha256:eb3a29d2a9307095bdc9e8f128d458aa8ee7fabb82db75b0d34ec98efa8f0d22",
  observation_content: "sha256:5fddf697efd9679674cef1ae0f2b3ef18bce50fec99c1f57e4fcec55e6b4b36c",
  observation_auth: "sha256:7516c41b066354b8f6a54896caf6a526f881224ce2155d9f8ed7204623e6eff1",
  outcome_content: "sha256:f9b9e7095d724a681ca6258751380354d5769fd8a141c295719decb747f29f57",
  outcome_auth: "sha256:5079e9e750fafcc91be6bc1cf3a2a9b388bd60e5a8aaa43fa955c49346a893fd",
  result_content: "sha256:a4ab1775f3cf93fc2383cc74817e30e4ee69ddcd134818f8568d38fcd98826e7",
  result_auth: "sha256:317848b1259ee339a4a002df2a6d0dc1458738be4afa419a27813aa4c40ce0b4",
  owner_content: "sha256:4d400c5514e5f42b1d51fa63379cf7659cb34bf31695a5b41bf65af97d5de1cc",
  owner_auth: "sha256:ce0e1368a3938947d3579e61b38505dfdd10a3f3685a4e08f82c74ab7ff63f8a",
  release_content: "sha256:9550ad9d111ce81acf2884b88a1c70ca53ed4c51a1ddadc5b6f85d9928d0350c",
  release_auth: "sha256:77e2af829563c950bcb515600e089e5a581d674768e434506a0c88675b1fd72c",
  completion_content: "sha256:57eb11b57fceb4c2f9cdf1e9cfa51613db00f88ec5cf88cfab19d2d15895d5da",
  completion_auth: "sha256:7341249009e46827cbdda4f94e541dc405890f580172ed8144063d6a42740521",
})
