import {describe,it,expect} from 'vitest';
import { buildTemplateComponentsForSend } from '@/lib/client/services/templateSendComponents';
describe('template delivery components',()=>{
  it.each(['image','video','document'])('includes %s attachment and body variables',type=>{
    const template={components:[{type:'HEADER',format:type.toUpperCase()}],body:'Hi {{1}}',parameters:['Customer']};
    const result=buildTemplateComponentsForSend(template,{type,link:'https://example.com/file',filename:'proof.pdf'});
    expect(result[0]).toMatchObject({type:'header',parameters:[{type,[type]:{link:'https://example.com/file'}}]});
    expect(result[1]).toEqual({type:'body',parameters:[{type:'text',text:'Customer'}]});
    expect(()=>buildTemplateComponentsForSend(template,undefined)).toThrow(/attachment/i);
  });
  it('preserves text-only sends and rejects missing variables',()=>{
    expect(buildTemplateComponentsForSend({body:'Hello'},undefined)).toEqual([]);
    expect(()=>buildTemplateComponentsForSend({body:'Hi {{1}}',parameters:[]},undefined)).toThrow(/variable/i);
  });
});

it('uses Meta media IDs for immediate delivery instead of a Cloudinary link',()=>{
  const result=buildTemplateComponentsForSend({components:[{type:'HEADER',format:'IMAGE'}],body:'Hello'},{type:'image',id:'123456',link:'https://example.com/unused'});
  expect(result).toEqual([{type:'header',parameters:[{type:'image',image:{id:'123456'}}]}]);
});
