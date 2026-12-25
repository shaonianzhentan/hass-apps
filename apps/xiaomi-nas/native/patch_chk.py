import sys, shutil, struct
from elftools.elf.elffile import ELFFile
import capstone
src="apk_native/libaxon.so"; dst=sys.argv[1]
shutil.copy(src,dst)
elf=ELFFile(open(dst,'rb'))
text=elf.get_section_by_name('.text'); base=text['sh_addr']
md=capstone.Cs(capstone.CS_ARCH_ARM64,capstone.CS_MODE_ARM); md.detail=True
ins=list(md.disasm(text.data(),base))
STUB=0x2ff0d0
for x in ins:
    if x.address==STUB: print("stub:",x.mnemonic,x.op_str); break
fails=set()
for x in ins:
    if x.mnemonic=='bl' and x.operands[0].type==capstone.CS_OP_IMM and x.operands[0].imm==STUB: fails.add(x.address)
print("canary fail 块:",len(fails))
nops=set()
for x in ins:
    ops=x.operands
    if x.mnemonic in ('cbz','cbnz','tbz','tbnz'):
        if ops[1].type==capstone.CS_OP_IMM and ops[1].imm in fails: nops.add(x.address)
        continue
    if x.mnemonic.startswith('b.') and ops and ops[0].type==capstone.CS_OP_IMM and ops[0].imm in fails:
        nops.add(x.address)
print("待 nop 分支:",len(nops))
f=open(dst,'r+b')
for va in nops:
    f.seek(text['sh_offset']+(va-base)); f.write(struct.pack('<I',0xD503201F))
f.close(); print("ok ->",dst)
