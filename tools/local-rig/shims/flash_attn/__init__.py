"""RigForge's flash-attn shim (MIT).

UniRig imports `flash_attn` (Dao-AILab), which has no official Windows wheels and needs an Ampere-or-newer GPU.
This stand-in implements the two entry points UniRig uses with PyTorch's scaled_dot_product_attention, so it
runs on Windows, on Pascal/Turing GPUs and on the CPU. It's only put on PYTHONPATH when the real package
can't be imported. Slower than real flash-attention, same results up to floating-point rounding.
"""
import torch
import torch.nn.functional as F

__version__ = "0.0.0+rigforge-shim"
RIGFORGE_SHIM = True


def _sdpa(q, k, v, dropout_p=0.0, softmax_scale=None, causal=False):
    # q, k, v: (L, H, D) → (1, H, L, D)
    q, k, v = (t.transpose(0, 1).unsqueeze(0) for t in (q, k, v))
    dt = q.dtype
    if q.is_cuda and q.dtype == torch.float16 and torch.cuda.get_device_capability(q.device)[0] < 7:
        q, k, v = q.float(), k.float(), v.float()  # Pascal: fp16 is 1/64 rate; fp32 is faster and safer
    out = F.scaled_dot_product_attention(q, k, v, dropout_p=dropout_p, is_causal=causal, scale=softmax_scale)
    return out.squeeze(0).transpose(0, 1).to(dt)


def flash_attn_varlen_qkvpacked_func(qkv, cu_seqlens, max_seqlen=None, dropout_p=0.0, softmax_scale=None, causal=False, **_):
    """qkv: (total, 3, H, D); cu_seqlens: (B+1,) int32 offsets. Returns (total, H, D)."""
    out = torch.empty_like(qkv[:, 0])
    offs = cu_seqlens.tolist()
    for a, b in zip(offs[:-1], offs[1:]):
        if b > a:
            q, k, v = qkv[a:b].unbind(1)
            out[a:b] = _sdpa(q, k, v, dropout_p, softmax_scale, causal)
    return out


def flash_attn_func(q, k, v, dropout_p=0.0, softmax_scale=None, causal=False, **_):
    """q, k, v: (B, L, H, D)."""
    return torch.stack([_sdpa(q[i], k[i], v[i], dropout_p, softmax_scale, causal) for i in range(q.shape[0])])
