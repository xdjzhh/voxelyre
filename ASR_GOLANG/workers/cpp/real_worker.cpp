#include "worker_protocol.hpp"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdlib>
#include <deque>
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

bool is_recv_timeout() {
#ifdef _WIN32
  return WSAGetLastError() == WSAETIMEDOUT;
#else
  return errno == EAGAIN || errno == EWOULDBLOCK;
#endif
}

// clean_timeout is set only when the very first byte of this read timed out,
// i.e. the stream is still intact and the caller may simply retry later.
bool recv_all(Socket socket, void* data, std::size_t size, bool* clean_timeout) {
  auto* p = static_cast<char*>(data);
  const std::size_t total = size;
  int retries = 0;
  while (size > 0) {
#ifdef _WIN32
    const int n = recv(socket, p, static_cast<int>(size), 0);
#else
    const auto n = recv(socket, p, size, 0);
#endif
    if (n > 0) {
      p += n;
      size -= static_cast<std::size_t>(n);
      retries = 0;
      continue;
    }
    if (n < 0 && is_recv_timeout()) {
      if (size == total) {
        *clean_timeout = true;
        return false;
      }
      // A frame split across TCP segments arrived mid-timeout; give the rest a moment.
      if (++retries <= 20) continue;
    }
    return false;
  }
  return true;
}

std::uint32_t read_be_u32(const std::uint8_t* p) {
  return (static_cast<std::uint32_t>(p[0]) << 24) |
         (static_cast<std::uint32_t>(p[1]) << 16) |
         (static_cast<std::uint32_t>(p[2]) << 8) |
         static_cast<std::uint32_t>(p[3]);
}

bool recv_frame(Socket socket, Frame& frame, bool* timed_out = nullptr) {
  std::uint8_t header[4];
  if (!recv_all(socket, header, sizeof(header), timed_out)) return false;
  const auto size = read_be_u32(header);
  if (size < 3 || size > asr_worker::kMaxFrameSize) return false;
  std::vector<std::uint8_t> body(size);
  if (!recv_all(socket, body.data(), body.size(), timed_out)) return false;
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

std::string ascii_lower(std::string value) {
  for (auto& ch : value) {
    if (ch >= 'A' && ch <= 'Z') ch = static_cast<char>(ch - 'A' + 'a');
  }
  return value;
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

bool json_bool(const std::string& payload, const std::string& key, bool fallback) {
  const std::string marker = "\"" + key + "\"";
  const auto start = payload.find(marker);
  if (start == std::string::npos) return fallback;
  const auto colon = payload.find(':', start + marker.size());
  if (colon == std::string::npos) return fallback;
  const auto value = payload.substr(colon + 1);
  if (value.find("true") != std::string::npos) return true;
  if (value.find("false") != std::string::npos) return false;
  return fallback;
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
  std::string session_id;
  std::string stream_id;
  Resampler resampler;
  int input_rate = kTargetRate;
  double audio_seconds = 0;
  double segment_start = 0;
  int segment_index = 0;
  std::string last_text;
  int generation = 0;
  bool correction = false;
  double first_capture_wall_ms = 0;
  bool dropping_backlog = false;
  // two-pass：当前段的重采样 PCM。段落边界完全由第一遍（流式模型 + endpoint）决定，
  // 段结束后整段交给离线模型重解码，结果按同一个 segmentId 覆盖第一遍的行。
  std::vector<float> segment_pcm;
  std::vector<float> prev_tail;  // 上一段末尾 0.25s，作为下一段的前置余量
  // 视频时间轴穿透：网关把 audio.meta 的 videoStart/videoEnd 打进每帧音频头，
  // worker 据此把输出帧时间直接换算到视频时间轴（absoluteTime），扩展端原样消费，
  // 使修正流与扩展本地 20M 行共用同一时间基准，替换匹配不再依赖二次锚点换算。
  double video_seconds = -1;       // 当前音频末端的视频时间；-1 = 尚未见过 meta
  double segment_start_video = 0; // 当前段起点的视频时间
};

// 一段结束后交给离线模型整段重解码的任务。
struct CorrectionTask {
  std::string session_id;
  std::string stream_id;
  int segment_index = 0;
  double line_start = 0;
  double line_end = 0;
  bool has_video = false;
  std::string raw_text;
  std::vector<float> samples;
  std::size_t pre_pad = 0;  // samples 开头属于上一段余量的部分
};

constexpr double kCorrectionTailPad = 0.2;                              // 切点后保留的余量（秒）
constexpr std::size_t kCorrectionLeadWindow = kTargetRate / 50;         // 20ms 能量窗口
constexpr double kCorrectionLeadThreshold = 0.005;                      // 约 -46 dBFS
constexpr std::size_t kCorrectionLeadKeep = kTargetRate / 10;           // 裁掉前置静音时保留的 0.1s
constexpr std::size_t kCorrectionPrePadMaxSamples = kTargetRate * 3 / 2;  // 最多带给下一段的前置音频
constexpr std::size_t kCorrectionMaxSamples = kTargetRate * 25;
constexpr int kMaxQueuedCorrectionsPerSession = 4;

class ModelInstance {
 public:
  ModelInstance(const fs::path& model_dir, const fs::path& punct_dir,
                int num_threads, const std::string& provider,
                const fs::path& offline_dir, const std::string& offline_provider,
                int offline_threads)
      : model_dir_(model_dir), punct_dir_(punct_dir), provider_(provider), offline_dir_(offline_dir) {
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
    config_.rule3_min_utterance_length = 8.0f;
    recognizer_ = SherpaOnnxCreateOnlineRecognizer(&config_);
    if (!recognizer_) throw std::runtime_error("SherpaOnnxCreateOnlineRecognizer failed");
    if (!offline_dir_.empty()) {
      const auto preprocessor = offline_dir_ / "preprocess.onnx";
      offline_pre_ = fs::exists(preprocessor) ? preprocessor.string() : find_model_file(offline_dir_, "preprocess");
      offline_enc_ = find_model_file(offline_dir_, "encode");
      offline_unc_ = find_model_file(offline_dir_, "uncached_decode");
      offline_cac_ = find_model_file(offline_dir_, "cached_decode");
      offline_tok_ = (offline_dir_ / "tokens.txt").string();
      SherpaOnnxOfflineRecognizerConfig offline_config{};
      offline_config.feat_config.sample_rate = kTargetRate;
      offline_config.feat_config.feature_dim = 80;
      offline_config.model_config.moonshine.preprocessor = offline_pre_.c_str();
      offline_config.model_config.moonshine.encoder = offline_enc_.c_str();
      offline_config.model_config.moonshine.uncached_decoder = offline_unc_.c_str();
      offline_config.model_config.moonshine.cached_decoder = offline_cac_.c_str();
      offline_config.model_config.tokens = offline_tok_.c_str();
      offline_config.model_config.num_threads = std::max(1, offline_threads);
      offline_config.model_config.provider = offline_provider.c_str();
      offline_config.model_config.debug = 0;
      offline_config.decoding_method = "greedy_search";
      offline_ = SherpaOnnxCreateOfflineRecognizer(&offline_config);
      if (!offline_) throw std::runtime_error("SherpaOnnxCreateOfflineRecognizer failed for " + offline_dir_.string());
      // 修正并发度 = 独立离线识别器实例数，由 ASR_CORRECTION_CONCURRENCY 控制（默认 1）。
      // 同一个实例上并发解码不安全（CUDA 下会触发 illegal memory access），所以每个修正线程
      // 独占一个实例；CUDA 下仍强制串行。
      correction_concurrency_ = std::max(1, env_int("ASR_CORRECTION_CONCURRENCY", 1));
      if (offline_provider != "cpu") correction_concurrency_ = 1;
      for (int i = 1; i < correction_concurrency_; ++i) {
        const auto extra = SherpaOnnxCreateOfflineRecognizer(&offline_config);
        if (extra) offline_pool_.push_back(extra);
      }
      correction_concurrency_ = static_cast<int>(offline_pool_.size()) + 1;
      for (int i = 0; i < correction_concurrency_; ++i) {
        correction_threads_.emplace_back([this, i] { correction_loop(i); });
      }
    }
    if (!punct_dir_.empty() && fs::exists(punct_dir_)) {
      const auto punct_model = punct_dir_ / "model.int8.onnx";
      const auto punct_vocab = punct_dir_ / "bpe.vocab";
      if (fs::exists(punct_model) && fs::exists(punct_vocab)) {
        punct_model_ = punct_model.string();
        punct_vocab_ = punct_vocab.string();
        SherpaOnnxOnlinePunctuationConfig punct_config{};
        punct_config.model.cnn_bilstm = punct_model_.c_str();
        punct_config.model.bpe_vocab = punct_vocab_.c_str();
        punct_config.model.num_threads = std::max(1, num_threads);
        punct_config.model.debug = 0;
        punct_config.model.provider = "cpu";
        punctuation_ = SherpaOnnxCreateOnlinePunctuation(&punct_config);
        if (!punctuation_) {
          std::cerr << "[ASR_CPP_WORKER] punctuation model failed to load" << std::endl;
        }
      } else {
        std::cerr << "[ASR_CPP_WORKER] punctuation files missing in "
                  << punct_dir_.string() << std::endl;
      }
    }
    std::cerr << "[ASR_CPP_WORKER] model=" << model_dir_.string()
              << " provider=" << provider_ << " threads=" << num_threads
              << " punctuation=" << (punctuation_ ? "online" : "disabled")
              << " offlineCorrection=" << (offline_ ? (offline_dir_.string() + " provider=" + offline_provider + " concurrency=" + std::to_string(correction_concurrency_)) : "disabled")
              << std::endl;
  }

  ~ModelInstance() {
    {
      std::lock_guard lock(queue_mutex_);
      stop_correction_ = true;
    }
    queue_cv_.notify_all();
    for (auto& thread : correction_threads_) {
      if (thread.joinable()) thread.join();
    }
    for (auto* recognizer : offline_pool_) SherpaOnnxDestroyOfflineRecognizer(recognizer);
    for (auto& [id, state] : streams_) {
      if (state && state->stream) SherpaOnnxDestroyOnlineStream(state->stream);
    }
    if (punctuation_) SherpaOnnxDestroyOnlinePunctuation(punctuation_);
    if (recognizer_) SherpaOnnxDestroyOnlineRecognizer(recognizer_);
    if (offline_) SherpaOnnxDestroyOfflineRecognizer(offline_);
  }

  bool has_offline_correction() const { return offline_ != nullptr; }

  // 取走某会话已完成的修正结果（后台线程产出），按入队顺序返回。
  std::vector<Output> take_pending(const std::string& session_id) {
    std::lock_guard lock(pending_mutex_);
    std::vector<Output> out;
    auto it = pending_.find(session_id);
    if (it == pending_.end()) return out;
    for (auto& o : it->second) out.push_back(std::move(o));
    pending_.erase(it);
    return out;
  }

  void discard_pending(const std::string& session_id) {
    {
      std::lock_guard lock(pending_mutex_);
      pending_.erase(session_id);
    }
    std::lock_guard queue_lock(queue_mutex_);
    queued_per_session_.erase(session_id);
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
    state->session_id = frame.session_id;
    state->input_rate = json_int(std::string(frame.payload.begin(), frame.payload.end()), "sampleRate", kTargetRate);
    state->correction = json_bool(std::string(frame.payload.begin(), frame.payload.end()), "correction", false);
    state->resampler.set_rate(state->input_rate);
    state->generation = ++generations_[frame.session_id];
    state->stream_id = "sherpa-stream-" + frame.session_id + "-g" + std::to_string(state->generation);
    const auto stream_id = state->stream_id;
    const auto input_rate = state->input_rate;
    const auto correction = state->correction;
    streams_[frame.session_id] = std::move(state);
    std::ostringstream payload;
    payload << "{\"model\":\"sherpa-onnx\",\"streamId\":\""
            << json_escape(stream_id) << "\",\"inputSampleRate\":" << input_rate
            << ",\"sampleRate\":16000,\"correction\":"
            << (correction ? "true" : "false")
            << ",\"punctuation\":" << (punctuation_ ? "true" : "false")
            << ",\"offlineCorrection\":" << (offline_ ? "true" : "false") << "}";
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
    double capture_wall_ms = 0;
    if ((frame.payload[0] & 1) != 0) {
      capture_wall_ms = asr_worker::read_le_f64(frame.payload.data() + 17);
      if (state.first_capture_wall_ms <= 0 && capture_wall_ms > 0) {
        state.first_capture_wall_ms = capture_wall_ms;
      }
      const double chunk_video_start = asr_worker::read_le_f64(frame.payload.data() + 1);
      const double chunk_video_end = asr_worker::read_le_f64(frame.payload.data() + 9);
      if (chunk_video_end > chunk_video_start) {
        // 首次见到 meta 时把当前段起点对齐到该块起点（中途才出现 meta 的兜底）
        if (state.video_seconds < 0) state.segment_start_video = chunk_video_start;
        state.video_seconds = chunk_video_end;
      }
    }
    const auto pcm = frame.payload.data() + kAudioHeaderSize;
    const auto sample_count = (frame.payload.size() - kAudioHeaderSize) / 2;
    std::vector<float> input(sample_count);
    for (std::size_t i = 0; i < sample_count; ++i) {
      const auto value = static_cast<std::int16_t>(pcm[i * 2] | (pcm[i * 2 + 1] << 8));
      input[i] = static_cast<float>(value) / 32768.0f;
    }
    auto samples = state.resampler.process(input);
    if (samples.empty()) return {};
    if (offline_ && state.correction) {
      state.segment_pcm.insert(state.segment_pcm.end(), samples.begin(), samples.end());
      if (state.segment_pcm.size() > kCorrectionMaxSamples) {
        state.segment_pcm.erase(state.segment_pcm.begin(),
                                state.segment_pcm.end() - static_cast<std::ptrdiff_t>(kCorrectionMaxSamples));
      }
    }
    const double duration = static_cast<double>(samples.size()) / kTargetRate;
    const double now_wall_ms = static_cast<double>(
        std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count());
    const double capture_age_ms = capture_wall_ms > 0
        ? std::max(0.0, now_wall_ms - capture_wall_ms) : 0.0;
    const double processing_lag_ms = state.first_capture_wall_ms > 0
        ? state.audio_seconds * 1000.0
            - (now_wall_ms - state.first_capture_wall_ms) : 0.0;
    if (state.dropping_backlog || capture_age_ms >= 20000.0 || processing_lag_ms >= 20000.0) {
      std::vector<Output> output;
      if (!state.dropping_backlog) {
        SherpaOnnxOnlineStreamReset(recognizer_, state.stream);
        state.last_text.clear();
        state.segment_pcm.clear();
        ++state.segment_index;
        state.segment_start = state.audio_seconds;
        state.segment_start_video = state.video_seconds;
        state.dropping_backlog = true;
        state.first_capture_wall_ms = capture_wall_ms > 0
            ? capture_wall_ms : now_wall_ms - state.audio_seconds * 1000.0;
        std::ostringstream payload;
        payload << "{\"type\":\"asr.gap\",\"droppedAudioSeconds\":"
                << duration << ",\"processingLagMs\":" << processing_lag_ms
                << ",\"reason\":\"remote PCM backlog exceeded 20 seconds\"}";
        output.push_back({Kind::State, frame.session_id, payload.str()});
      }
      state.audio_seconds += duration;
      if (capture_age_ms <= 1000.0 && processing_lag_ms < 1000.0) {
        state.dropping_backlog = false;
        state.first_capture_wall_ms = capture_wall_ms > 0 ? capture_wall_ms : now_wall_ms;
      }
      return output;
    }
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
    if (offline_) {
      // 等本会话排队中的修正跑完，最后一段的修正随 stopped 一起返回。
      std::unique_lock lock(queue_mutex_);
      queue_cv_.wait_for(lock, std::chrono::seconds(3), [&] {
        auto it = queued_per_session_.find(frame.session_id);
        return it == queued_per_session_.end() || it->second == 0;
      });
    }
    for (auto& pending : take_pending(frame.session_id)) output.push_back(std::move(pending));
    output.push_back({Kind::State, frame.session_id, R"({"type":"asr.state","state":"stopped"})"});
    SherpaOnnxDestroyOnlineStream(state.stream);
    streams_.erase(it);
    return output;
  }

  std::vector<Output> emit_result(const std::string& session_id, StreamState& state, bool force_final) {
    const auto* result = SherpaOnnxGetOnlineStreamResult(recognizer_, state.stream);
    if (!result) return {};
    const std::string raw_text = result->text ? result->text : "";
    // two-pass：离线模型可用时，修正文本只来自第二遍整段重解码，不再做标点修正。
    const bool two_pass = state.correction && offline_ != nullptr;
    std::string text = raw_text;
    if (state.correction && !two_pass && punctuation_ && !raw_text.empty()) {
      // Zipformer emits uppercase tokens. The punctuation model is trained on
      // normal-case English and returns uppercase input unchanged, so lower
      // only the correction input while keeping the raw subtitle untouched.
      const auto punctuation_input = ascii_lower(raw_text);
      const char* punctuated = SherpaOnnxOnlinePunctuationAddPunct(
          punctuation_, punctuation_input.c_str());
      if (punctuated) {
        text = punctuated;
        SherpaOnnxOnlinePunctuationFreeText(punctuated);
      }
    }
    std::vector<Output> output;
    const bool endpoint = force_final || SherpaOnnxOnlineStreamIsEndpoint(recognizer_, state.stream);
    // 本段 PCM 中留给下一段的起点（默认整段都归本段）
    std::size_t correction_cut = state.segment_pcm.size();
    if (!raw_text.empty() && (endpoint || raw_text != state.last_text)) {
      // 有视频时间轴时输出绝对时间（absoluteTime），无 meta 时保持会话相对秒
      const bool has_video = state.video_seconds >= 0;
      const double line_start = has_video ? state.segment_start_video : state.segment_start;
      const double line_end = has_video ? state.video_seconds : state.audio_seconds;
      const auto emit_line = [&](const char* type, const std::string& value) {
        std::ostringstream payload;
        payload << "{\"type\":\"" << type
                << "\",\"segmentId\":\"" << json_escape(state.stream_id + "-seg" + std::to_string(state.segment_index))
                << "\",\"streamId\":\"" << json_escape(state.stream_id)
                << "\",\"start\":" << line_start
                << ",\"end\":" << line_end
                << ",\"text\":\"" << json_escape(value)
                << "\",\"complete\":" << (endpoint ? "true" : "false")
                << (has_video ? ",\"absoluteTime\":true" : "") << "}";
        output.push_back({Kind::Result, session_id, payload.str()});
      };
      emit_line(endpoint ? "subtitle.final" : "subtitle.partial", raw_text);
      if (two_pass && endpoint) {
        // 流式模型有算法延迟：endpoint 触发时音频已越过真实语音末端（约 0.4s），
        // 若下一句紧接着开始，按 endpoint 时刻切段会把下一句的开头并进本段。
        // 以最后一个 token 的时间戳（相对于本段起点，stream reset 后从 0 计）作为切点，
        // 其后的音频留给下一段作为前置余量。
        // 仅对自然 endpoint 生效：Stop 触发的强制收尾里，尾部补零阶段吐出的 token
        // 时间戳不可靠，而且其后不会再有下一句，无需切分。
        double speech_end = state.audio_seconds;
        if (!force_final && result->timestamps && result->count > 0) {
          speech_end = std::clamp(state.segment_start + kCorrectionTailPad + result->timestamps[result->count - 1],
                                   state.segment_start, state.audio_seconds);
        }
        correction_cut = enqueue_correction(state, raw_text, line_start, line_end, has_video, speech_end);
      } else if (state.correction && !two_pass && !text.empty()) {
        emit_line("subtitle.revise", text);
      }
      if (!endpoint) state.last_text = raw_text;
    }
    // Reset on every endpoint, including silence-only endpoints. The previous
    // Python engine reset the stream in both cases. Leaving an empty endpoint
    // open carries stale decoder context into the next utterance.
    if (endpoint) {
      if (!text.empty()) ++state.segment_index;
      state.segment_start = state.audio_seconds;
      state.segment_start_video = state.video_seconds;
      state.last_text.clear();
      if (offline_) {
        // 切点之后的音频归下一段：作为下一句的前置余量，避免吃掉它的首音。
        auto keep_from = state.segment_pcm.begin() + static_cast<std::ptrdiff_t>(
            std::min(correction_cut, state.segment_pcm.size()));
        const auto max_tail = std::min<std::size_t>(state.segment_pcm.end() - keep_from, kCorrectionPrePadMaxSamples);
        state.prev_tail.assign(state.segment_pcm.end() - static_cast<std::ptrdiff_t>(max_tail),
                               state.segment_pcm.end());
        state.segment_pcm.clear();
      }
      SherpaOnnxOnlineStreamReset(recognizer_, state.stream);
    }
    SherpaOnnxDestroyOnlineRecognizerResult(result);
    return output;
  }

  // 第一遍定段后入队：prev_tail + 整段 PCM（截至 speech_end），交给后台线程离线重解码。
  // 返回本段 PCM 中留给下一段的起始下标。
  std::size_t enqueue_correction(const StreamState& state, const std::string& raw_text,
                                 double line_start, double line_end, bool has_video, double speech_end) {
    const auto total = state.segment_pcm.size();
    double relative = (speech_end - state.segment_start) * kTargetRate;
    if (!(relative >= 0)) relative = 0;
    const auto cut = std::min(total, static_cast<std::size_t>(relative));
    auto task = std::make_unique<CorrectionTask>();
    task->session_id = state.session_id;
    task->stream_id = state.stream_id;
    task->segment_index = state.segment_index;
    task->line_start = line_start;
    task->line_end = line_end;
    task->has_video = has_video;
    task->raw_text = raw_text;
    task->samples = state.prev_tail;
    task->pre_pad = task->samples.size();
    task->samples.insert(task->samples.end(), state.segment_pcm.begin(),
                         state.segment_pcm.begin() + static_cast<std::ptrdiff_t>(cut));
    if (task->samples.size() > kCorrectionMaxSamples) {
      task->samples.erase(task->samples.begin(),
                          task->samples.end() - static_cast<std::ptrdiff_t>(kCorrectionMaxSamples));
    }
    std::lock_guard lock(queue_mutex_);
    auto& queued = queued_per_session_[task->session_id];
    if (queued >= kMaxQueuedCorrectionsPerSession) {
      // 积压时丢掉该会话最旧的一段，保留第一遍的结果。
      for (auto it = queue_.begin(); it != queue_.end(); ++it) {
        if ((*it)->session_id == task->session_id) {
          queue_.erase(it);
          --queued;
          break;
        }
      }
    }
    ++queued;
    queue_.push_back(std::move(task));
    queue_cv_.notify_one();
    return cut;
  }

  std::string decode_offline(const float* data, std::size_t count) const {
    // 修正线程各自绑定自己的识别器实例；主线程调用时退回主实例。
    const SherpaOnnxOfflineRecognizer* recognizer = tls_offline_ ? tls_offline_ : offline_;
    const SherpaOnnxOfflineStream* stream = SherpaOnnxCreateOfflineStream(recognizer);
    if (!stream) return "";
    SherpaOnnxAcceptWaveformOffline(stream, kTargetRate, data, static_cast<int32_t>(count));
    SherpaOnnxDecodeOfflineStream(recognizer, stream);
    const auto* result = SherpaOnnxGetOfflineStreamResult(stream);
    std::string text = result && result->text ? result->text : "";
    SherpaOnnxDestroyOfflineRecognizerResult(result);
    SherpaOnnxDestroyOfflineStream(stream);
    const auto first = text.find_first_not_of(" \t\r\n");
    const auto last = text.find_last_not_of(" \t\r\n");
    return first == std::string::npos ? "" : text.substr(first, last - first + 1);
  }

  // 返回首个有声窗口的起始下标（按 kCorrectionLeadWindow 计算 RMS），全静音返回 count。
  static std::size_t first_voiced(const std::vector<float>& samples, std::size_t count) {
    for (std::size_t start = 0; start + kCorrectionLeadWindow <= count; start += kCorrectionLeadWindow) {
      double energy = 0;
      for (std::size_t i = start; i < start + kCorrectionLeadWindow; ++i) energy += samples[i] * samples[i];
      if (std::sqrt(energy / kCorrectionLeadWindow) > kCorrectionLeadThreshold) return start;
    }
    return count;
  }

  // 离线 Moonshine 对“前置静音 + 特定时长”的输入会直接输出结束符（空文本，且确定性复现）。
  // 第一遍已确认段内有语音，所以结果为空时依次重试（实测能量裁剪能救回绝大多数）：
  //   1) 去掉上一段带来的余量；2) 按能量裁掉前置静音；
  //   3) 前置补静音改变对齐（不丢内容）；4) 每 0.5s 逐步跳过开头（最后手段）。
  std::string correct(const CorrectionTask& task) const {
    const auto& samples = task.samples;
    const auto count = samples.size();
    const auto min_useful = static_cast<std::size_t>(kTargetRate);
    std::string text = decode_offline(samples.data(), count);
    if (!text.empty() || count < min_useful) return text;
    const auto pad = std::min(task.pre_pad, count);
    if (pad > 0 && count - pad >= min_useful / 2) text = decode_offline(samples.data() + pad, count - pad);
    if (text.empty()) {
      const auto voiced = first_voiced(samples, count);
      const auto keep_from = voiced > kCorrectionLeadKeep ? voiced - kCorrectionLeadKeep : 0;
      if (keep_from > 0 && count - keep_from >= min_useful / 2) {
        text = decode_offline(samples.data() + keep_from, count - keep_from);
      }
    }
    for (const double lead : {0.5, 1.0}) {
      if (!text.empty()) break;
      std::vector<float> padded(static_cast<std::size_t>(lead * kTargetRate), 0.0f);
      padded.insert(padded.end(), samples.begin(), samples.end());
      text = decode_offline(padded.data(), padded.size());
    }
    const auto step = static_cast<std::size_t>(kTargetRate) / 2;
    int attempts = 0;
    for (std::size_t skip = step; text.empty() && attempts < 6 && count - skip >= min_useful; skip += step, ++attempts) {
      text = decode_offline(samples.data() + skip, count - skip);
    }
    return text;
  }

  void correction_loop(int index) {
    tls_offline_ = index == 0 ? offline_ : offline_pool_[static_cast<std::size_t>(index - 1)];
    // 进程启动后首次解码有数秒的运行时预热（CUDA 上约 3.8s），先用 1 秒静音垫一下，
    // 免得第一段的修正明显晚到。每个实例各预热一次。
    try {
      const std::vector<float> warmup(static_cast<std::size_t>(kTargetRate), 0.0f);
      decode_offline(warmup.data(), warmup.size());
    } catch (...) {
    }
    while (true) {
      std::unique_ptr<CorrectionTask> task;
      {
        std::unique_lock lock(queue_mutex_);
        queue_cv_.wait(lock, [this] { return stop_correction_ || !queue_.empty(); });
        if (stop_correction_ && queue_.empty()) return;
        task = std::move(queue_.front());
        queue_.pop_front();
      }
      std::string text;
      try {
        text = correct(*task);
      } catch (const std::exception& e) {
        std::cerr << "[ASR_CPP_WORKER] offline correction failed: " << e.what() << std::endl;
      } catch (...) {
        std::cerr << "[ASR_CPP_WORKER] offline correction failed: unknown error" << std::endl;
      }
      // 结果入队与计数递减必须在同一把锁内，stop() 才不会在结果落地前看到 0。
      std::lock_guard lock(queue_mutex_);
      auto queued_it = queued_per_session_.find(task->session_id);
      const bool live = queued_it != queued_per_session_.end();
      if (live && text.empty()) {
        std::cerr << "[ASR_CPP_WORKER] offline correction returned empty text: session=" << task->session_id
                  << " segment=" << task->segment_index << " samples=" << task->samples.size() << std::endl;
      }
      if (live && !text.empty() && text != task->raw_text) {
        std::ostringstream payload;
        payload << "{\"type\":\"subtitle.revise\",\"segmentId\":\""
                << json_escape(task->stream_id + "-seg" + std::to_string(task->segment_index))
                << "\",\"streamId\":\"" << json_escape(task->stream_id)
                << "\",\"start\":" << task->line_start
                << ",\"end\":" << task->line_end
                << ",\"text\":\"" << json_escape(text)
                << "\",\"complete\":true,\"source\":\"offline\""
                << (task->has_video ? ",\"absoluteTime\":true" : "") << "}";
        std::lock_guard pending_lock(pending_mutex_);
        pending_[task->session_id].push_back({Kind::Result, task->session_id, payload.str()});
      }
      if (live && --queued_it->second <= 0) queued_per_session_.erase(queued_it);
      queue_cv_.notify_all();
    }
  }

  static std::vector<Output> error(const std::string& session_id, const std::string& message) {
    return {{Kind::Error, session_id, "{\"type\":\"error\",\"error\":\"" + json_escape(message) + "\"}"}};
  }

  fs::path model_dir_;
  fs::path punct_dir_;
  std::string provider_;
  std::string encoder_, decoder_, joiner_, tokens_;
  std::string punct_model_, punct_vocab_;
  SherpaOnnxOnlineRecognizerConfig config_{};
  const SherpaOnnxOnlineRecognizer* recognizer_ = nullptr;
  const SherpaOnnxOnlinePunctuation* punctuation_ = nullptr;
  // two-pass 第二遍
  fs::path offline_dir_;
  std::string offline_pre_, offline_enc_, offline_unc_, offline_cac_, offline_tok_;
  // 当前线程绑定的离线识别器实例（仅修正线程设置）
  inline static thread_local const SherpaOnnxOfflineRecognizer* tls_offline_ = nullptr;
  const SherpaOnnxOfflineRecognizer* offline_ = nullptr;  // 主实例，也是 0 号修正线程的实例
  std::vector<const SherpaOnnxOfflineRecognizer*> offline_pool_;  // 其余修正线程独占的实例
  int correction_concurrency_ = 0;
  std::vector<std::thread> correction_threads_;
  std::mutex queue_mutex_;
  std::condition_variable queue_cv_;
  std::deque<std::unique_ptr<CorrectionTask>> queue_;
  std::map<std::string, int> queued_per_session_;
  bool stop_correction_ = false;  // 受 queue_mutex_ 保护
  std::mutex pending_mutex_;
  std::map<std::string, std::deque<Output>> pending_;
  std::mutex mutex_;
  std::map<std::string, std::unique_ptr<StreamState>> streams_;
  std::map<std::string, int> generations_;
};

void handle_connection(Socket socket, ModelInstance& model) {
  std::mutex send_mutex;
  Frame frame;
  std::string current_session;
  const auto send_output = [&](const Output& output) {
    return send_frame(socket, send_mutex, {output.kind, output.session_id,
                                            std::vector<std::uint8_t>(output.payload.begin(), output.payload.end())});
  };
  // 后台修正线程会异步产出结果：短超时轮询接收，超时时把已完成的结果发出去。
  if (model.has_offline_correction()) {
#ifdef _WIN32
    const DWORD timeout_ms = 100;
    setsockopt(socket, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&timeout_ms), sizeof(timeout_ms));
#else
    timeval timeout{};
    timeout.tv_usec = 100000;
    setsockopt(socket, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
#endif
  }
  const auto flush_pending = [&]() {
    for (const auto& output : model.take_pending(current_session)) {
      if (!send_output(output)) return false;
    }
    return true;
  };
  while (true) {
    bool timed_out = false;
    if (!recv_frame(socket, frame, &timed_out)) {
      if (!timed_out) break;
      if (!flush_pending()) break;
      continue;
    }
    if (!frame.session_id.empty()) current_session = frame.session_id;
    if (frame.kind == Kind::Hello) continue;
    if (frame.kind == Kind::Start || frame.kind == Kind::Config || frame.kind == Kind::Audio ||
        frame.kind == Kind::Stop || frame.kind == Kind::Ping) {
      bool ok = true;
      for (const auto& output : model.handle(frame)) {
        if (!send_output(output)) {
          ok = false;
          break;
        }
      }
      if (!ok) break;
      if (model.has_offline_correction() && !flush_pending()) break;
    }
  }
  model.discard_pending(current_session);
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
    const auto punct_dir = fs::path(env_or("ASR_PUNCT_MODEL_DIR", ""));
    const auto provider = env_or("ASR_PROVIDER", "cpu");
    const auto threads = env_int("ASR_NUM_THREADS", 2);
    // two-pass 第二遍：ASR_CORRECTION_MODEL_DIR 非空才加载离线模型。
    const auto offline_dir = fs::path(env_or("ASR_CORRECTION_MODEL_DIR", ""));
    const auto offline_provider = env_or("ASR_CORRECTION_PROVIDER", provider);
    const auto offline_threads = env_int("ASR_CORRECTION_THREADS", 1);
    const auto port = env_int("ASR_WORKER_PORT", argc > 1 ? std::atoi(argv[1]) : 9101);
    ModelInstance model(model_dir, punct_dir, threads, provider, offline_dir, offline_provider, offline_threads);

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
