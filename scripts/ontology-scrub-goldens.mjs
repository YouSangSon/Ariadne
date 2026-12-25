import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { scrub } from '../lib/scrub.mjs'
assert.equal(process.version,'v24.22.2')
const source=readFileSync(new URL('../lib/scrub.mjs',import.meta.url))
assert.equal(createHash('sha256').update(source).digest('hex'),'dd47410bb096d6f99480c06fead927a4caf025def3a8ff931044f1dcc5302627')
const a='A'.repeat(32), b='B'.repeat(24)
const privateKeyHeader=(edge,type='')=>['-----',edge,' ',type,'PRIVATE KEY','-----'].join('')
const inputs=[...['\u00a0','\ufeff','\v','\u0085','\u2028'].map(w=>'Bearer'+w+b),'_sk-'+a,'é sk-'+a,'\ud800😀sk-'+a+'\udfff😀','sk-ant-'+a,'Bearer eyJhbGciOiJub25lIn0.abcdefgh.abcdefghijklmno','postgres://a:b@host/x','postgres://a:b@host\u00a0suffix',privateKeyHeader('BEGIN')+'\ud800😀\n'+privateKeyHeader('END'),'AWS_SECRET_ACCESS_KEY\ufeff=\v'+'A1'.repeat(20),
 'sk_test_'+a,'ghp_'+a,'xoxb-'+a,'AKIA'+'A'.repeat(16),'AIza'+'A'.repeat(35),'npm_'+'A'.repeat(36),'sk-ant-'+a+' sk-'+a,'xsk-'+a,'sk-'+a+'-tail','postgres://a:b@host\u0085tail','_ghp_'+a,'😀Bearer '+b+'\ud800',privateKeyHeader('BEGIN','RSA ')+'a\r\nb'+privateKeyHeader('END','EC ')]
const units=s=>Array.from({length:s.length},(_,i)=>s.charCodeAt(i))
const cases=inputs.map(input=>{const result=scrub(input);return {input:units(input),text:units(result.text),detections:result.detections}})
const output={node:process.version,source_sha256:createHash('sha256').update(source).digest('hex'),cases}
const path=new URL('../contracts/ontology/unicode-17/scrub-cases.json',import.meta.url)
if(process.argv[2]==='--write')writeFileSync(path,JSON.stringify(output,null,2)+'\n')
else assert.deepEqual(JSON.parse(readFileSync(path)),output)
