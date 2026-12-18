







  // BLOCK: /main/a

import Message from "../../core/message.js";





  

  

  






  export default function Block(context){

    if (this.constructor !== Block) throw Error(Message.USE_CONSTRUCTOR);

this.context=context;

const { engine, flow, caller, error }=context || {};

const _this=this;


    this.run= function (){
        
      const args=Array.from(arguments);
const input=arguments[0];

      return new Promise((resolve,reject)=>{

        (async () => {
          try{
              
const v=flow.get();



const m = null;




const form=null;



const c={
  caller,
  resolve,
  reject,
  args,
  get form(){return form||caller?.form},
  
  get module(){return m||caller?.module},
  
  get for(){
    // Proxy pattern for nested loop variable resolution with closure semantics
    // Inner loops shadow outer loops, but parent scope is accessible via fallback
    return caller?.for || {};
  }
};


if (engine?.signal?.aborted) throw Object.assign(new Error('The run was stopped.'), { code: 'RUN_STOPPED' });



engine?.step?.("/main/a");






              

              

              
              
              
              

              
              

              

              

              



              

              
                
flow.set("o",{"list":["2021-01-01T00:00:00.000Z"],"when":Thu Jan 02 2020 01:00:00 GMT+0100 (Central European Standard Time)});


              

              
                

              

              
                
                


              

              
              

              
              

              
              
              

              
                
                  resolve();
                
              

              

              
          }
          catch(error){
            reject(error);
          }
        })();
      });
    }

    Object.freeze(this);  
  }




  Block.TypeId="82056046-a765-ff54-3b8d-daef39d51746";
Block.ParentTypeId="71a71d19-189d-44ee-ef8c-36d80e4db197";
Block.IndexKey="/main/a";




   

