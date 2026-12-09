"""Voice-cloning engines PodCut can install and run locally.

Metadata here is plain data so the manager can list engines without importing any ML libraries.
`load(engine_id, device)` is only called inside that engine's own virtualenv (see worker.py).
"""
import os

ENGINES = {
    "chatterbox": {
        "name": "Chatterbox",
        "by": "Resemble AI",
        "license": "MIT",
        "commercial_ok": True,
        "languages": "English",
        "vram": "~4 GB (runs on CPU, slowly)",
        "notes": "Recommended default. Strong speaker similarity; every output carries an inaudible PerTh watermark.",
        "venv": "chatterbox",
        "pip": ["chatterbox-tts"],
    },
    "chatterbox-multilingual": {
        "name": "Chatterbox Multilingual",
        "by": "Resemble AI",
        "license": "MIT",
        "commercial_ok": True,
        "languages": "23 languages",
        "vram": "~5 GB",
        "notes": "Use for non-English podcasts. Watermarked output.",
        "venv": "chatterbox",
        "pip": ["chatterbox-tts"],
    },
    "qwen3-tts": {
        "name": "Qwen3-TTS 1.7B",
        "by": "Alibaba Qwen",
        "license": "Apache-2.0",
        "commercial_ok": True,
        "languages": "10 languages",
        "vram": "6–8 GB",
        "notes": "Very natural prosody; clones from a few seconds of audio. Uses the episode transcript as reference text.",
        "venv": "qwen3",
        "pip": ["qwen-tts", "soundfile"],
        "model": "Qwen/Qwen3-TTS-12Hz-1.7B-Base",
    },
    "qwen3-tts-small": {
        "name": "Qwen3-TTS 0.6B",
        "by": "Alibaba Qwen",
        "license": "Apache-2.0",
        "commercial_ok": True,
        "languages": "10 languages",
        "vram": "4–6 GB",
        "notes": "Smaller, faster Qwen3-TTS for modest GPUs.",
        "venv": "qwen3",
        "pip": ["qwen-tts", "soundfile"],
        "model": "Qwen/Qwen3-TTS-12Hz-0.6B-Base",
    },
    "f5-tts": {
        "name": "F5-TTS v1",
        "by": "SWivid",
        "license": "Code MIT, weights CC-BY-NC-4.0",
        "commercial_ok": False,
        "languages": "English, Chinese",
        "vram": "~4 GB",
        "notes": "Flow-matching model with very faithful timbre. Non-commercial weights.",
        "venv": "f5",
        "pip": ["f5-tts", "soundfile"],
    },
    "xtts-v2": {
        "name": "XTTS-v2",
        "by": "Coqui (idiap fork)",
        "license": "Coqui Public Model License",
        "commercial_ok": False,
        "languages": "17 languages",
        "vram": "~4 GB",
        "notes": "Mature and widely used; a little more robotic than newer models. Non-commercial license.",
        "venv": "xtts",
        "pip": ["coqui-tts", "soundfile"],
    },
}

if os.environ.get("VOICE_SERVER_DEV") == "1":
    # A fake engine for testing the plumbing without a GPU: emits a tone as long as the text.
    ENGINES["test-tone"] = {
        "name": "Test tone (dev only)", "by": "PodCut", "license": "MIT", "commercial_ok": True,
        "languages": "—", "vram": "none", "notes": "Plumbing test; not a voice.",
        "venv": "test", "pip": [],
    }

LANG_NAMES = {
    "en": "English", "zh": "Chinese", "ja": "Japanese", "ko": "Korean", "de": "German",
    "fr": "French", "ru": "Russian", "pt": "Portuguese", "es": "Spanish", "it": "Italian",
}


def pick_device():
    import torch
    if torch.cuda.is_available():
        return "cuda"
    if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def load(engine_id):
    """Return synth(text, ref_wav_path, ref_text, lang, out_path) for the engine."""
    cfg = ENGINES[engine_id]

    if engine_id == "test-tone":
        import math, struct, wave

        def synth(text, ref_path, ref_text, lang, out_path):
            sr, secs = 24000, max(1.0, len(text.split()) * 0.35)
            with wave.open(out_path, "wb") as w:
                w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
                w.writeframes(b"".join(
                    struct.pack("<h", int(8000 * math.sin(2 * math.pi * 220 * i / sr)))
                    for i in range(int(sr * secs))))
        return synth

    import soundfile as sf
    device = pick_device()

    def to_numpy(wav):
        if hasattr(wav, "detach"):
            wav = wav.detach().cpu().numpy()
        return wav.squeeze()

    if engine_id == "chatterbox":
        from chatterbox.tts import ChatterboxTTS
        model = ChatterboxTTS.from_pretrained(device=device)

        def synth(text, ref_path, ref_text, lang, out_path):
            wav = model.generate(text, audio_prompt_path=ref_path)
            sf.write(out_path, to_numpy(wav), model.sr)
        return synth

    if engine_id == "chatterbox-multilingual":
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS
        model = ChatterboxMultilingualTTS.from_pretrained(device=device)

        def synth(text, ref_path, ref_text, lang, out_path):
            wav = model.generate(text, language_id=lang or "en", audio_prompt_path=ref_path)
            sf.write(out_path, to_numpy(wav), model.sr)
        return synth

    if engine_id in ("qwen3-tts", "qwen3-tts-small"):
        import torch
        from qwen_tts import Qwen3TTSModel
        model = Qwen3TTSModel.from_pretrained(
            cfg["model"],
            device_map="cuda:0" if device == "cuda" else device,
            dtype=torch.bfloat16 if device == "cuda" else torch.float32,
        )

        def synth(text, ref_path, ref_text, lang, out_path):
            wavs, sr = model.generate_voice_clone(
                text=text, language=LANG_NAMES.get(lang, "English"),
                ref_audio=ref_path, ref_text=ref_text)
            sf.write(out_path, to_numpy(wavs[0]), sr)
        return synth

    if engine_id == "f5-tts":
        from f5_tts.api import F5TTS
        model = F5TTS(device=device)

        def synth(text, ref_path, ref_text, lang, out_path):
            # Empty ref_text makes F5 transcribe the sample itself.
            wav, sr, _ = model.infer(ref_file=ref_path, ref_text=ref_text or "", gen_text=text)
            sf.write(out_path, to_numpy(wav), sr)
        return synth

    if engine_id == "xtts-v2":
        from TTS.api import TTS
        model = TTS("tts_models/multilingual/multi-dataset/xtts_v2").to(device)

        def synth(text, ref_path, ref_text, lang, out_path):
            model.tts_to_file(text=text, speaker_wav=ref_path, language=lang or "en", file_path=out_path)
        return synth

    raise ValueError(f"Unknown engine {engine_id}")
