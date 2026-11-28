#include "worker_protocol.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <iomanip>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include <sherpa-onnx/c-api/c-api.h>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#pragma comment(lib, "Ws2_32.lib")
using Socket = SOCKET;
constexpr Socket kInvalidSocket = INVALID_SOCKET;
#else
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>
using Socket = int;
constexpr Socket kInvalidSocket = -1;
#endif

namespace fs = std::filesystem;
using asr_worker::Frame;
using asr_worker::Kind;

namespace {

constexpr int kTargetRate = 16000;
constexpr std::size_t kAudioHeaderSize = 25;

std::string env_or(const char* name, const std::string& fallback) {
  const char* value = std::getenv(name);
  return value && *value ? value : fallback;
}

int env_int(const char* name, int fallback) {
  try {
    return std::stoi(env_or(name, std::to_string(fallback)));
  } catch (...) {
    return fallback;
  }
}

void close_socket(Socket socket) {
  if (socket == kInvalidSocket) return;
#ifdef _WIN32
  closesocket(socket);
#else
  close(socket);
#endif
}

bool send_all(Socket socket, const void* data, std::size_t size) {
  const auto* p = static_cast<const char*>(data);
  while (size > 0) {
#ifdef _WIN32
    const int n = send(socket, p, static_cast<int>(size), 0);
#else
    const auto n = send(socket, p, size, 0);
#endif
    if (n <= 0) return false;
    p += n;
    size -= static_cast<std::size_t>(n);
  }
  return true;
}

bool recv_all(Socket socket, void* data, std::size_t size) {
  auto* p = static_cast<char*>(data);
  while (size > 0) {
#ifdef _WIN32
    const int n = recv(socket, p, static_cast<int>(size), 0);
#else
    const auto n = recv(socket, p, size, 0);
#endif
    if (n <= 0) return false;
    p += n;
    size -= static_cast<std::size_t>(n);
  }
  return true;
}

std::uint32_t read_be_u32(const std::uint8_t* p) {
  return (static_cast<std::uint32_t>(p[0]) << 24) |
         (static_cast<std::uint32_t>(p[1]) << 16) |
         (static_cast<std::uint32_t>(p[2]) << 8) |
         static_cast<std::uint32_t>(p[3]);
}

bool recv_frame(Socket socket, Frame& frame) {
  std::uint8_t header[4];
  if (!recv_all(socket, header, sizeof(header))) return false;
  const auto size = read_be_u32(header);
  if (size < 3 || size > asr_worker::kMaxFrameSize) return false;
  std::vector<std::uint8_t> body(size);
  if (!recv_all(socket, body.data(), body.size())) return false;
  try {
    frame = asr_worker::decode_body(body);
    return true;
  } catch (const std::exception& e) {
    std::cerr << "invalid worker frame: " << e.what() << std::endl;
    return false;
  }
}

bool send_frame(Socket socket, std::mutex& send_mutex, const Frame& frame) {
  const auto body = asr_worker::encode_body(frame);
  if (body.size() > asr_worker::kMaxFrameSize) return false;
  std::uint8_t header[4] = {
      static_cast<std::uint8_t>((body.size() >> 24) & 0xff),
      static_cast<std::uint8_t>((body.size() >> 16) & 0xff),
      static_cast<std::uint8_t>((body.size() >> 8) & 0xff),
      static_cast<std::uint8_t>(body.size() & 0xff),
  };
  std::lock_guard lock(send_mutex);
  return send_all(socket, header, sizeof(header)) &&
         send_all(socket, body.data(), body.size());
}

std::string json_escape(const std::string& value) {
  std::ostringstream out;
  for (unsigned char c : value) {
    switch (c) {
      case '"': out << "\\\""; break;
      case '\\': out << "\\\\"; break;
      case '\b': out << "\\b"; break;
      case '\f': out << "\\f"; break;
      case '\n': out << "\\n"; break;
      case '\r': out << "\\r"; break;
      case '\t': out << "\\t"; break;
      default:
        if (c < 0x20) {
          out << "\\u" << std::hex << std::setw(4) << std::setfill('0')
              << static_cast<int>(c) << std::dec;
        } else {
          out << c;
        }
    }
  }
  return out.str();
}

std::string json_string(const std::string& payload, const std::string& key,
                        const std::string& fallback = "") {
  const std::string marker = "\"" + key + "\"";
  const auto start = payload.find(marker);
  if (start == std::string::npos) return fallback;
  const auto colon = payload.find(':', start + marker.size());
  const auto quote = payload.find('"', colon == std::string::npos ? start : colon);
  if (colon == std::string::npos || quote == std::string::npos) return fallback;
  std::string result;
  for (std::size_t i = quote + 1; i < payload.size(); ++i) {
    if (payload[i] == '"' && payload[i - 1] != '\\') return result;
    if (payload[i] == '\\' && i + 1 < payload.size()) {
      ++i;
      result.push_back(payload[i]);
    } else {
      result.push_back(payload[i]);
    }
  }
  return fallback;
}

int json_int(const std::string& payload, const std::string& key, int fallback) {
  const std::string marker = "\"" + key + "\"";
  const auto start = payload.find(marker);
  if (start == std::string::npos) return fallback;
  const auto colon = payload.find(':', start + marker.size());
  if (colon == std::string::npos) return fallback;
  try {
    return std::stoi(payload.substr(colon + 1));
  } catch (...) {
    return fallback;
  }
}

std::string find_model_file(const fs::path& dir, const std::string& stem) {
  fs::path fallback;
  for (const auto& entry : fs::directory_iterator(dir)) {
    if (!entry.is_regular_file()) continue;
    const auto name = entry.path().filename().string();
    if (name.rfind(stem, 0) != 0 || entry.path().extension() != ".onnx") continue;
    if (name.find(".int8.") != std::string::npos) return entry.path().string();
    if (fallback.empty()) fallback = entry.path();
  }
  if (fallback.empty()) throw std::runtime_error("missing model file: " + stem);
  return fallback.string();
}

struct Resampler {
  int input_rate = kTargetRate;
  double step = 1.0;
  double phase = 0.0;
  std::vector<float> buffer;

  void set_rate(int rate) {
    if (rate < 8000 || rate > 192000) throw std::runtime_error("invalid sample rate");
    input_rate = rate;
    step = static_cast<double>(rate) / kTargetRate;
    phase = 0;
    buffer.clear();
  }

  std::vector<float> process(const std::vector<float>& samples) {
    if (input_rate == kTargetRate) return samples;
    buffer.insert(buffer.end(), samples.begin(), samples.end());
    if (buffer.size() < 2) return {};
    const auto last = static_cast<double>(buffer.size() - 1);
    std::vector<float> result;
    for (double position = phase; position < last; position += step) {
      const auto left = static_cast<std::size_t>(position);
      const auto fraction = static_cast<float>(position - left);
      result.push_back(buffer[left] * (1.0f - fraction) + buffer[left + 1] * fraction);
    }
    if (!result.empty()) {
      const double next_phase = phase + result.size() * step;
      const auto consumed = static_cast<std::size_t>(next_phase);
	    if (consumed >= buffer.size()) {
	      // For exact ratios such as 48 kHz -> 16 kHz, the whole input
	      // chunk has been consumed. Keeping it would feed all historical
	      // audio into every subsequent chunk and produce repeated text.
	      phase = next_phase - static_cast<double>(buffer.size());
	      buffer.clear();
	    } else if (consumed > 0) {
	      buffer.erase(buffer.begin(), buffer.begin() + consumed);
	      phase = next_phase - consumed;
	    }
    }
    return result;
  }
};

struct Output {
  Kind kind;
  std::string session_id;
  std::string payload;
};

struct StreamState {
  const SherpaOnnxOnlineStream* stream = nullptr;
  std::string stream_id;
  Resampler resampler;
  int input_rate = kTargetRate;
  double audio_seconds = 0;
  double segment_start = 0;
  int segment_index = 0;
  std::string last_text;
  int generation = 0;
};

class ModelInstance {
 public:
  ModelInstance(const fs::path& model_dir, int num_threads, const std::string& provider)
      : model_dir_(model_dir), provider_(provider) {
    if (!fs::exists(model_dir_)) throw std::runtime_error("model directory does not exist");
    encoder_ = find_model_file(model_dir_, "encoder");
    decoder_ = find_model_file(model_dir_, "decoder");
    joiner_ = find_model_file(model_dir_, "joiner");
    tokens_ = (model_dir_ / "tokens.txt").string();
    config_ = {};
    config_.feat_config.sample_rate = kTargetRate;
    config_.feat_config.feature_dim = 80;
    config_.model_config.transducer.encoder = encoder_.c_str();
    config_.model_config.transducer.decoder = decoder_.c_str();
    config_.model_config.transducer.joiner = joiner_.c_str();
    config_.model_config.tokens = tokens_.c_str();
    config_.model_config.num_threads = num_threads;
    config_.model_config.provider = provider_.c_str();
    config_.model_config.debug = 0;
    config_.model_config.modeling_unit = "cjkchar";
    config_.decoding_method = "greedy_search";
    config_.enable_endpoint = 1;
    config_.rule1_min_trailing_silence = 2.4f;
    config_.rule2_min_trailing_silence = 1.2f;
    config_.rule3_min_utterance_length = 20.0f;
    recognizer_ = SherpaOnnxCreateOnlineRecognizer(&config_);
    if (!recognizer_) throw std::runtime_error("SherpaOnnxCreateOnlineRecognizer failed");
    std::cerr << "[ASR_CPP_WORKER] model=" << model_dir_.string()
              << " provider=" << provider_ << " threads=" << num_threads << std::endl;
  }

  ~ModelInstance() {
    for (auto& [id, state] : streams_) {
      if (state && state->stream) SherpaOnnxDestroyOnlineStream(state->stream);
    }
    if (recognizer_) SherpaOnnxDestroyOnlineRecognizer(recognizer_);
  }

  std::vector<Output> handle(const Frame& frame) {
    std::lock_guard lock(mutex_);
    switch (frame.kind) {
      case Kind::Start: return start(frame);
      case Kind::Config: return config(frame);
      case Kind::Audio: return audio(frame);
      case Kind::Stop: return stop(frame);
      case Kind::Ping: return {{Kind::Pong, frame.session_id, {}}};
      default: return {};
    }
  }

 private:
  std::vector<Output> start(const Frame& frame) {
    if (streams_.find(frame.session_id) != streams_.end()) {
      return {{Kind::Error, frame.session_id,
               R"({"type":"error","error":"ASR stream already exists; send session.stop first"})"}};
    }
    auto state = std::make_unique<StreamState>();
    state->stream = SherpaOnnxCreateOnlineStream(recognizer_);
    if (!state->stream) {
      return {{Kind::Error, frame.session_id,
               R"({"type":"error","error":"failed to create sherpa stream"})"}};
    }
    state->input_rate = json_int(std::string(frame.payload.begin(), frame.payload.end()), "sampleRate", kTargetRate);
    state->resampler.set_rate(state->input_rate);
    state->generation = ++generations_[frame.session_id];
    state->stream_id = "sherpa-stream-" + frame.session_id + "-g" + std::to_string(state->generation);
    const auto stream_id = state->stream_id;
    const auto input_rate = state->input_rate;
    streams_[frame.session_id] = std::move(state);
    std::ostringstream payload;
    payload << "{\"model\":\"sherpa-onnx\",\"streamId\":\""
            << json_escape(stream_id) << "\",\"inputSampleRate\":" << input_rate
            << ",\"sampleRate\":16000}";
    return {{Kind::Ready, frame.session_id, payload.str()}};
  }

  std::vector<Output> config(const Frame& frame) {
    auto it = streams_.find(frame.session_id);
    if (it == streams_.end()) return error(frame.session_id, "unknown ASR stream");
    const auto input_rate = json_int(std::string(frame.payload.begin(), frame.payload.end()), "sampleRate", kTargetRate);
    try {
      it->second->input_rate = input_rate;
      it->second->resampler.set_rate(input_rate);
    } catch (const std::exception& e) {
      return error(frame.session_id, e.what());
    }
    return {};
  }

  std::vector<Output> audio(const Frame& frame) {
    auto it = streams_.find(frame.session_id);
    if (it == streams_.end()) return error(frame.session_id, "unknown ASR stream");
    if (frame.payload.size() < kAudioHeaderSize || ((frame.payload.size() - kAudioHeaderSize) % 2) != 0) {
      return error(frame.session_id, "invalid audio payload");
    }
    auto& state = *it->second;
    const auto pcm = frame.payload.data() + kAudioHeaderSize;
    const auto sample_count = (frame.payload.size() - kAudioHeaderSize) / 2;
    std::vector<float> input(sample_count);
    for (std::size_t i = 0; i < sample_count; ++i) {
      const auto value = static_cast<std::int16_t>(pcm[i * 2] | (pcm[i * 2 + 1] << 8));
      input[i] = static_cast<float>(value) / 32768.0f;
    }
    auto samples = state.resampler.process(input);
    if (samples.empty()) return {};
    SherpaOnnxOnlineStreamAcceptWaveform(state.stream, kTargetRate, samples.data(), static_cast<int32_t>(samples.size()));
    while (SherpaOnnxIsOnlineStreamReady(recognizer_, state.stream)) {
      SherpaOnnxDecodeOnlineStream(recognizer_, state.stream);
    }
    state.audio_seconds += static_cast<double>(samples.size()) / kTargetRate;
    return emit_result(frame.session_id, state, false);
  }

  std::vector<Output> stop(const Frame& frame) {
    auto it = streams_.find(frame.session_id);
    if (it == streams_.end()) return {};
    auto& state = *it->second;
    SherpaOnnxOnlineStreamInputFinished(state.stream);
    while (SherpaOnnxIsOnlineStreamReady(recognizer_, state.stream)) {
      SherpaOnnxDecodeOnlineStream(recognizer_, state.stream);
    }
    auto output = emit_result(frame.session_id, state, true);
    output.push_back({Kind::State, frame.session_id, R"({"type":"asr.state","state":"stopped"})"});
    SherpaOnnxDestroyOnlineStream(state.stream);
    streams_.erase(it);
    return output;
  }

  std::vector<Output> emit_result(const std::string& session_id, StreamState& state, bool force_final) {
    const auto* result = SherpaOnnxGetOnlineStreamResult(recognizer_, state.stream);
    if (!result) return {};
    const std::string text = result->text ? result->text : "";
    std::vector<Output> output;
    const bool endpoint = force_final || SherpaOnnxOnlineStreamIsEndpoint(recognizer_, state.stream);
    if (!text.empty() && (endpoint || text != state.last_text)) {
      std::ostringstream payload;
      payload << "{\"type\":\"subtitle." << (endpoint ? "final" : "partial")
              << "\",\"segmentId\":\"" << json_escape(state.stream_id + "-seg" + std::to_string(state.segment_index))
              << "\",\"streamId\":\"" << json_escape(state.stream_id)
              << "\",\"start\":" << state.segment_start
              << ",\"end\":" << state.audio_seconds
              << ",\"text\":\"" << json_escape(text)
              << "\",\"complete\":" << (endpoint ? "true" : "false") << "}";
      output.push_back({Kind::Result, session_id, payload.str()});
      if (!endpoint) {
        state.last_text = text;
      }
    }
    // Reset on every endpoint, including silence-only endpoints. The previous
    // Python engine reset the stream in both cases. Leaving an empty endpoint
    // open carries stale decoder context into the next utterance.
    if (endpoint) {
      if (!text.empty()) ++state.segment_index;
      state.segment_start = state.audio_seconds;
      state.last_text.clear();
      SherpaOnnxOnlineStreamReset(recognizer_, state.stream);
    }
    SherpaOnnxDestroyOnlineRecognizerResult(result);
    return output;
  }

  static std::vector<Output> error(const std::string& session_id, const std::string& message) {
    return {{Kind::Error, session_id, "{\"type\":\"error\",\"error\":\"" + json_escape(message) + "\"}"}};
  }

  fs::path model_dir_;
  std::string provider_;
  std::string encoder_, decoder_, joiner_, tokens_;
  SherpaOnnxOnlineRecognizerConfig config_{};
  const SherpaOnnxOnlineRecognizer* recognizer_ = nullptr;
  std::mutex mutex_;
  std::map<std::string, std::unique_ptr<StreamState>> streams_;
  std::map<std::string, int> generations_;
};

void handle_connection(Socket socket, ModelInstance& model) {
  std::mutex send_mutex;
  Frame frame;
  while (recv_frame(socket, frame)) {
    if (frame.kind == Kind::Hello) continue;
    if (frame.kind == Kind::Start || frame.kind == Kind::Config || frame.kind == Kind::Audio ||
        frame.kind == Kind::Stop || frame.kind == Kind::Ping) {
      for (const auto& output : model.handle(frame)) {
        if (!send_frame(socket, send_mutex, {output.kind, output.session_id,
                                             std::vector<std::uint8_t>(output.payload.begin(), output.payload.end())})) {
          close_socket(socket);
          return;
        }
      }
    }
  }
  close_socket(socket);
}

}  // namespace

int main(int argc, char** argv) {
#ifdef _WIN32
  WSADATA wsa{};
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
    std::cerr << "WSAStartup failed" << std::endl;
    return 1;
  }
#endif
  try {
    const char* model_dir_env = std::getenv("ASR_MODEL_DIR");
    if (model_dir_env == nullptr || *model_dir_env == '\0') {
      throw std::runtime_error("ASR_MODEL_DIR must be set to the sherpa-onnx model directory");
    }
    const auto model_dir = fs::path(model_dir_env);
    const auto provider = env_or("ASR_PROVIDER", "cpu");
    const auto threads = env_int("ASR_NUM_THREADS", 2);
    const auto port = env_int("ASR_WORKER_PORT", argc > 1 ? std::atoi(argv[1]) : 9101);
    ModelInstance model(model_dir, threads, provider);

    const Socket server = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (server == kInvalidSocket) throw std::runtime_error("socket() failed");
    int yes = 1;
#ifdef _WIN32
    setsockopt(server, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&yes), sizeof(yes));
#else
    setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
#endif
    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(static_cast<unsigned short>(port));
    if (bind(server, reinterpret_cast<const sockaddr*>(&address), sizeof(address)) != 0) {
      close_socket(server);
      throw std::runtime_error("bind() failed");
    }
    if (listen(server, 16) != 0) {
      close_socket(server);
      throw std::runtime_error("listen() failed");
    }
    std::cout << "[ASR_CPP_WORKER] listening on 127.0.0.1:" << port << std::endl;
    while (true) {
      sockaddr_in client_address{};
#ifdef _WIN32
      int client_size = sizeof(client_address);
#else
      socklen_t client_size = sizeof(client_address);
#endif
      const Socket client = accept(server, reinterpret_cast<sockaddr*>(&client_address), &client_size);
      if (client == kInvalidSocket) continue;
      std::thread(handle_connection, client, std::ref(model)).detach();
    }
  } catch (const std::exception& e) {
    std::cerr << "[ASR_CPP_WORKER] fatal: " << e.what() << std::endl;
#ifdef _WIN32
    WSACleanup();
#endif
    return 1;
  }
}
