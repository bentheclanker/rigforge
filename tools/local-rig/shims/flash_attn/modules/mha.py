"""Pure-PyTorch MHA with the same parameter names as flash_attn.modules.mha.MHA (Wqkv / Wq + Wkv / out_proj),
so UniRig's checkpoints load unchanged. Part of RigForge's flash-attn shim (MIT)."""
import math
import torch
import torch.nn as nn
import torch.nn.functional as F


class MHA(nn.Module):
    def __init__(self, embed_dim, num_heads, num_heads_kv=None, cross_attn=False, qkv_proj_bias=True, out_proj_bias=True,
                 dropout=0.0, softmax_scale=None, causal=False, device=None, dtype=None, **_):
        super().__init__()
        self.embed_dim, self.num_heads = embed_dim, num_heads
        self.num_heads_kv = num_heads_kv or num_heads
        self.cross_attn, self.causal, self.dropout = cross_attn, causal, dropout
        self.head_dim = embed_dim // num_heads
        self.softmax_scale = softmax_scale or 1.0 / math.sqrt(self.head_dim)
        kv_dim = 2 * self.head_dim * self.num_heads_kv
        fk = {"device": device, "dtype": dtype}
        if cross_attn:
            self.Wq = nn.Linear(embed_dim, embed_dim, bias=qkv_proj_bias, **fk)
            self.Wkv = nn.Linear(embed_dim, kv_dim, bias=qkv_proj_bias, **fk)
        else:
            self.Wqkv = nn.Linear(embed_dim, embed_dim + kv_dim, bias=qkv_proj_bias, **fk)
        self.out_proj = nn.Linear(embed_dim, embed_dim, bias=out_proj_bias, **fk)

    def forward(self, x, x_kv=None, key_padding_mask=None, **_):
        B, L, _E = x.shape
        H, Hk, D = self.num_heads, self.num_heads_kv, self.head_dim
        if self.cross_attn:
            src = x if x_kv is None else x_kv
            q = self.Wq(x).view(B, L, H, D)
            kv = self.Wkv(src).view(B, src.shape[1], 2, Hk, D)
            k, v = kv.unbind(2)
        else:
            qkv = self.Wqkv(x)
            q = qkv[..., : H * D].view(B, L, H, D)
            k, v = qkv[..., H * D:].view(B, L, 2, Hk, D).unbind(2)
        if Hk != H:
            k = k.repeat_interleave(H // Hk, dim=2)
            v = v.repeat_interleave(H // Hk, dim=2)
        mask = None
        if key_padding_mask is not None:
            mask = key_padding_mask[:, None, None, :].to(torch.bool)
        out = F.scaled_dot_product_attention(q.transpose(1, 2), k.transpose(1, 2), v.transpose(1, 2), attn_mask=mask,
                                             dropout_p=self.dropout if self.training else 0.0, is_causal=self.causal and x_kv is None,
                                             scale=self.softmax_scale)
        return self.out_proj(out.transpose(1, 2).reshape(B, L, H * D))
