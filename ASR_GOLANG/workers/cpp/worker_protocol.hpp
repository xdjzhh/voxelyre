#pragma once

#include <cstdint>
#include <cstring>
#include <stdexcept>
#include <string>
#include <vector>

namespace asr_worker {

constexpr std::uint32_t kMaxFrameSize = 4 * 1024 * 1024;

enum class Kind : std::uint8_t {
  Hello = 1,
  Start = 2,
  Config = 3,
  Audio = 4,
  Stop = 5,
  Ping = 6,
  Ready = 101,
  Result = 102,
  State = 103,
  Error = 104,
  Pong = 105,
};

struct Frame {
  Kind kind{};
  std::string session_id;
  std::vector<std::uint8_t> payload;
};

inline void append_be_u16(std::vector<std::uint8_t>& out, std::uint16_t value) {
  out.push_back(static_cast<std::uint8_t>((value >> 8) & 0xff));
  out.push_back(static_cast<std::uint8_t>(value & 0xff));
}

inline std::uint16_t read_be_u16(const std::uint8_t* data) {
  return static_cast<std::uint16_t>((static_cast<std::uint16_t>(data[0]) << 8) | data[1]);
}

inline std::vector<std::uint8_t> encode_body(const Frame& frame) {
  if (frame.session_id.size() > 65535) {
    throw std::runtime_error("session id too long");
  }
  std::vector<std::uint8_t> body;
  body.reserve(3 + frame.session_id.size() + frame.payload.size());
  body.push_back(static_cast<std::uint8_t>(frame.kind));
  append_be_u16(body, static_cast<std::uint16_t>(frame.session_id.size()));
  body.insert(body.end(), frame.session_id.begin(), frame.session_id.end());
  body.insert(body.end(), frame.payload.begin(), frame.payload.end());
  return body;
}

inline Frame decode_body(const std::vector<std::uint8_t>& body) {
  if (body.size() < 3) {
    throw std::runtime_error("worker frame body too short");
  }
  const auto session_size = static_cast<std::size_t>(read_be_u16(body.data() + 1));
  if (3 + session_size > body.size()) {
    throw std::runtime_error("invalid worker session id length");
  }
  Frame frame;
  frame.kind = static_cast<Kind>(body[0]);
  frame.session_id.assign(reinterpret_cast<const char*>(body.data() + 3), session_size);
  frame.payload.assign(body.begin() + 3 + session_size, body.end());
  return frame;
}

inline double read_le_f64(const std::uint8_t* data) {
  std::uint64_t bits = 0;
  for (int i = 0; i < 8; ++i) {
    bits |= static_cast<std::uint64_t>(data[i]) << (i * 8);
  }
  double value;
  static_assert(sizeof(double) == sizeof(bits), "double must be IEEE-754 binary64");
  std::memcpy(&value, &bits, sizeof(value));
  return value;
}

}  // namespace asr_worker
